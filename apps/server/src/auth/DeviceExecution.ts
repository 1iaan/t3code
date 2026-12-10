import {
  AuthOrchestrationOperateScope,
  MessageId,
  RunId,
  ThreadId,
  type ModelSelection,
  type ProjectId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSettings from "../serverSettings.ts";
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

export const mayExecute = Effect.fn("DeviceExecution.mayExecute")(function* (
  input: ExecutionTarget,
) {
  if (!(yield* hasGrants(input))) return false;
  // Replay in device mode consumes bundled fixtures and makes no client-side tool requests.
  const replay = yield* Config.Boolean("T3CODE_DEVICE_RESOURCE_REPLAY").pipe(
    Config.withDefault(false),
  );
  if (!replay) return false;
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
  const instance = settings.providerInstances[input.modelSelection.instanceId];
  if (instance?.driver !== "acpRegistry") return false;
  const config = instance.config as Record<string, unknown>;
  const node = yield* HostProcess.ExecutablePath;
  const script = yield* (yield* Path.Path).fromFileUrl(
    new URL("../../scripts/dev-replay-agent.ts", import.meta.url),
  );
  const args = config.commandArgs;
  return (
    config.source === "local" &&
    config.commandPath === node &&
    Array.isArray(args) &&
    args.length === 2 &&
    args[0] === script &&
    args[1] === "--device-resource-replay"
  );
});
