import {
  AuthOrchestrationOperateScope,
  MessageId,
  RunId,
  ThreadId,
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { usesDeviceCodexSandbox } from "../provider/DeviceCodexSandbox.ts";
import * as ServerSettings from "../serverSettings.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import {
  codexTestEnabled,
  legacyPairedSubject,
  resourceDeviceSubject,
  resourceMode,
} from "./DeviceResources.ts";

export const mayStartCodexTest = Effect.fn("DeviceExecution.mayStartCodexTest")(function* (
  instanceId: ModelSelection["instanceId"] | undefined,
) {
  if (!(yield* resourceMode)) return true;
  if (instanceId === undefined) return false;
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
  const driver = settings.providerInstances[instanceId]?.driver ?? instanceId;
  return driver !== "codex" || (yield* codexTestEnabled());
});

const messagePrefix = "device-resource:";

export const messageIdForDevice = (device: string, messageId: string) =>
  MessageId.make(`${messagePrefix}${device}:${messageId}`);

export function deviceForMessage(messageId: MessageId | undefined): string | undefined {
  if (typeof messageId !== "string" || !messageId.startsWith(messagePrefix)) return undefined;
  return messageId.slice(messagePrefix.length).split(":", 1)[0] ?? "";
}

export interface DeviceRunControl {
  readonly device: string;
  readonly mayExecute: (target: Omit<ExecutionTarget, "device">) => Effect.Effect<boolean>;
}

/** Supplied by the authenticated device RPC handler, never by a command payload. */
export const RunControl = Context.Reference<DeviceRunControl | null>("t3/auth/DeviceRunControl", {
  defaultValue: () => null,
});

type ExecutionTarget = {
  readonly device: string;
  readonly projectId: ProjectId;
  readonly modelSelection: Pick<ModelSelection, "instanceId" | "model">;
};

const hasGrants = Effect.fn("DeviceExecution.hasGrants")(function* (input: ExecutionTarget) {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  const rows = yield* sql<{ count: number }>`
    SELECT count(*) AS count FROM auth_resources r JOIN auth_sessions s ON s.session_id = ${input.device}
    WHERE s.subject IN (${resourceDeviceSubject}, ${legacyPairedSubject}) AND s.revoked_at IS NULL AND s.expires_at > ${now}
      AND EXISTS (SELECT 1 FROM json_each(s.scopes) WHERE value = ${AuthOrchestrationOperateScope})
      AND ((r.kind = 'workspace' AND r.resource_id = ${input.projectId} AND EXISTS (
          SELECT 1 FROM projection_projects p WHERE p.project_id = r.resource_id AND p.deleted_at IS NULL
        )) OR (r.kind = 'model' AND r.provider_instance_id = ${input.modelSelection.instanceId}
          AND r.resource_id = ${input.modelSelection.model}))
      AND (r.owner_session_id = s.session_id OR (r.kind = 'model' AND r.public_model = 1)
        OR EXISTS (SELECT 1 FROM auth_resource_grants g
          WHERE g.resource_key = r.id AND g.session_id = s.session_id))
  `;
  return rows[0]?.count === 2;
});

export const revokedQueuedRuns = Effect.fn("DeviceExecution.revokedQueuedRuns")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const queued = yield* sql<{
    runId: RunId;
    threadId: ThreadId;
    projectId: ProjectId;
    messageId: MessageId;
    instanceId: ModelSelection["instanceId"];
    model: string;
  }>`
    SELECT r.run_id AS runId, t.thread_id AS threadId, t.project_id AS projectId,
      r.payload_json ->> '$.userMessageId' AS messageId,
      r.payload_json ->> '$.modelSelection.instanceId' AS instanceId,
      r.payload_json ->> '$.modelSelection.model' AS model
    FROM orchestration_v2_projection_runs r
    JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
    WHERE r.status = 'queued' AND t.deleted_at IS NULL
      AND substr(r.payload_json ->> '$.userMessageId', 1, ${messagePrefix.length}) = ${messagePrefix}
  `;
  return yield* Effect.filter(queued, (row) =>
    hasGrants({
      device: deviceForMessage(row.messageId) ?? "",
      projectId: row.projectId,
      modelSelection: { instanceId: row.instanceId, model: row.model },
    }).pipe(Effect.map((granted) => !granted)),
  );
});

const supportsDeviceProvider = Effect.fn("DeviceExecution.supportsDeviceProvider")(function* (
  instanceId: ProviderInstanceId,
  instance: ProviderInstanceConfig | undefined,
) {
  if (instance === undefined || instance.enabled === false) return false;
  const config = instance.config as Readonly<Record<string, unknown>> | undefined;
  if (instance.driver === "codex") {
    return config?.setupMode !== "managed" && (yield* usesDeviceCodexSandbox(instanceId));
  }
  // Device Replay consumes bundled fixtures and makes no client-side tool requests.
  if (instance.driver !== "acpRegistry") return false;
  const replay = yield* Config.Boolean("T3CODE_DEVICE_RESOURCE_REPLAY").pipe(
    Config.withDefault(false),
  );
  if (!replay) return false;

  const node = yield* HostProcess.ExecutablePath;
  const script = yield* (yield* Path.Path).fromFileUrl(
    new URL("../../scripts/dev-replay-agent.ts", import.meta.url),
  );
  const args = config?.commandArgs;
  return (
    config?.source === "local" &&
    config.commandPath === node &&
    Array.isArray(args) &&
    args.length === 2 &&
    args[0] === script &&
    args[1] === "--device-resource-replay"
  );
});

export const grantableProviders = Effect.fn("DeviceExecution.grantableProviders")(function* (
  providers: ReadonlyArray<ServerProvider>,
) {
  const settingsService = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  if (Option.isNone(settingsService)) return [];
  const settings = yield* settingsService.value.getSettings.pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (!settings) return [];
  const ready = providers.filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      provider.availability !== "unavailable" &&
      (provider.status === "ready" || provider.status === "warning") &&
      provider.auth.status !== "unauthenticated",
  );
  const allowed = yield* Effect.filter(ready, (provider) =>
    supportsDeviceProvider(provider.instanceId, settings.providerInstances[provider.instanceId]),
  ).pipe(Effect.orElseSucceed(() => []));
  return allowed.flatMap((provider) => {
    const hidden = settings.providerModelPreferences?.[provider.instanceId]?.hiddenModels ?? [];
    const order = new Map(
      (settings.providerModelPreferences?.[provider.instanceId]?.modelOrder ?? []).map(
        (slug, index) => [slug, index],
      ),
    );
    const models = provider.models
      .filter((model) => !hidden.includes(model.slug))
      .sort((a, b) => (order.get(a.slug) ?? order.size) - (order.get(b.slug) ?? order.size));
    return models.length > 0 ? [{ ...provider, models }] : [];
  });
});

export const mayExecute = Effect.fn("DeviceExecution.mayExecute")(function* (
  input: ExecutionTarget,
) {
  if (!(yield* hasGrants(input))) return false;
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
  const instanceId = input.modelSelection.instanceId;
  const instance = settings.providerInstances[instanceId];
  if (!(yield* supportsDeviceProvider(instanceId, instance))) return false;
  if (instance?.driver === "codex") {
    const sql = yield* SqlClient.SqlClient;
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const projects = yield* sql<{ id: string; root: string }>`
      SELECT project_id AS id, workspace_root AS root FROM projection_projects WHERE deleted_at IS NULL
    `;
    const current = projects.find(({ id }) => id === input.projectId);
    if (current === undefined) return false;
    const root = yield* fs.realPath(current.root);
    const overlap = yield* Effect.findFirst(projects, ({ id, root: otherRoot }) =>
      id === current.id
        ? Effect.succeed(false)
        : fs.realPath(otherRoot).pipe(
            Effect.orElseSucceed(() => path.resolve(otherRoot)),
            Effect.map(
              (other) => isWithinRoot(path, root, other) || isWithinRoot(path, other, root),
            ),
          ),
    );
    return overlap._tag === "None";
  }
  return true;
});
