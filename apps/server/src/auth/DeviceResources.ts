import {
  AuthAccessWriteScope,
  type AuthResourceChange,
  type AuthResourceSnapshot,
  type EnvironmentSessionPrincipalShape,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

type Principal = Pick<EnvironmentSessionPrincipalShape, "sessionId" | "subject" | "scopes">;

export const resourceDeviceSubject = "resource-paired-device";
export const legacyPairedSubject = "one-time-token";
export const resourceMode = Config.Boolean("T3CODE_DEVICE_RESOURCE_ACL").pipe(
  Config.withDefault(false),
);

export const isAdministrator = (principal: Principal) =>
  principal.scopes.has(AuthAccessWriteScope) &&
  [
    "administrative-bootstrap",
    "desktop-bootstrap",
    "reusable-dev-token",
    "reusable-dev-token-child",
  ].includes(principal.subject);

const encodeModelKeys = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
);
const decodeGrantIds = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));

export const registerCatalog = Effect.fn("DeviceResources.registerCatalog")(function* (
  providers: ReadonlyArray<ServerProvider>,
) {
  const sql = yield* SqlClient.SqlClient;
  const models = providers.flatMap((provider) =>
    provider.models.map((model) => [provider.instanceId, model.slug] as const),
  );
  yield* sql`
    INSERT INTO auth_resources (kind, provider_instance_id, resource_id)
    SELECT 'model', value ->> 0, value ->> 1 FROM json_each(${encodeModelKeys(models)})
    WHERE true ON CONFLICT (kind, provider_instance_id, resource_id) DO NOTHING
  `;
});

export const codexTestEnabled = Effect.fn("DeviceResources.codexTestEnabled")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [policy] = yield* sql<{ enabled: number }>`
    SELECT codex_test_enabled AS enabled FROM auth_resource_policy WHERE singleton = 1
  `;
  return policy?.enabled === 1;
});

export const read = Effect.fn("DeviceResources.read")(function* (principal: Principal) {
  const sql = yield* SqlClient.SqlClient;
  const admin = isAdministrator(principal);
  const now = DateTime.formatIso(yield* DateTime.now);
  const rows = yield* sql<{
    key: number;
    kind: "workspace" | "model";
    instanceId: string;
    name: string;
    owner: string | null;
    publicModel: number;
    grants: string;
  }>`
    SELECT r.id AS key, r.kind, r.provider_instance_id AS instanceId,
      COALESCE(p.title, r.resource_id) AS name, r.owner_session_id AS owner,
      r.public_model AS publicModel,
      CASE WHEN ${Number(admin)} OR r.owner_session_id = ${principal.sessionId} THEN (
        SELECT json_group_array(g.session_id) FROM auth_resource_grants g
        JOIN auth_sessions s ON s.session_id = g.session_id
        WHERE g.resource_key = r.id AND s.revoked_at IS NULL AND s.expires_at > ${now}
      ) ELSE '[]' END AS grants
    FROM auth_resources r LEFT JOIN projection_projects p
      ON r.kind = 'workspace' AND p.project_id = r.resource_id
    WHERE (r.kind = 'model' OR (p.project_id IS NOT NULL AND p.deleted_at IS NULL))
      AND (${Number(admin)} OR r.owner_session_id = ${principal.sessionId} OR r.public_model = 1
        OR EXISTS (SELECT 1 FROM auth_resource_grants g WHERE g.resource_key = r.id
          AND g.session_id = ${principal.sessionId}))
    ORDER BY r.kind, r.provider_instance_id, name, r.id
  `;
  const canManage = (owner: string | null) => admin || owner === principal.sessionId;
  const legacyPairs = yield* resourceMode.pipe(Effect.orElseSucceed(() => false));
  const devices =
    admin || rows.some((row) => canManage(row.owner))
      ? yield* sql<{ id: string; label: string }>`
        SELECT session_id AS id, COALESCE(client_label, client_browser, client_device_type) AS label
        FROM auth_sessions WHERE revoked_at IS NULL AND expires_at > ${now}
          AND (subject = ${resourceDeviceSubject} OR (${Number(legacyPairs)} = 1 AND subject = ${legacyPairedSubject})) ORDER BY label, id
      `
      : [];
  return {
    administrator: admin,
    ...(admin && legacyPairs ? { codexTestEnabled: yield* codexTestEnabled() } : {}),
    devices,
    resources: rows.map((row) => ({
      key: row.key,
      kind: row.kind,
      instanceId: row.instanceId,
      name: row.name,
      owner: row.owner,
      publicModel: row.publicModel === 1,
      canManage: canManage(row.owner),
      grants: decodeGrantIds(row.grants),
    })),
  } satisfies AuthResourceSnapshot;
});

export const change = Effect.fn("DeviceResources.change")(function* (
  principal: Principal,
  input: AuthResourceChange,
) {
  const sql = yield* SqlClient.SqlClient;
  const admin = isAdministrator(principal);
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const now = DateTime.formatIso(yield* DateTime.now);
      const [session] = yield* sql`SELECT 1 FROM auth_sessions
        WHERE session_id = ${principal.sessionId} AND subject = ${principal.subject}
          AND revoked_at IS NULL AND expires_at > ${now}`;
      if (!session) return false;

      if (input.action === "codex-test") {
        if (!admin || !(yield* resourceMode.pipe(Effect.orElseSucceed(() => false)))) return false;
        yield* sql`UPDATE auth_resource_policy SET codex_test_enabled = ${Number(input.enabled)} WHERE singleton = 1`;
        return true;
      }
      const resource = yield* sql`SELECT 1 FROM auth_resources WHERE id = ${input.key}
      AND (${Number(admin)} OR owner_session_id = ${principal.sessionId})`;
      if (!resource.length) return false;
      if (input.action === "public") {
        if (!admin) return false;
        const rows = yield* sql`UPDATE auth_resources SET public_model = ${Number(input.enabled)}
        WHERE id = ${input.key} AND kind = 'model' RETURNING id`;
        return rows.length === 1;
      }
      const legacyPairs = yield* resourceMode.pipe(Effect.orElseSucceed(() => false));
      const target = yield* sql`SELECT 1 FROM auth_sessions WHERE session_id = ${input.device}
      AND (subject = ${resourceDeviceSubject} OR (${Number(legacyPairs)} = 1 AND subject = ${legacyPairedSubject}))
      AND revoked_at IS NULL AND expires_at > ${now}`;
      if (!target.length) return false;
      if (input.enabled) {
        yield* sql`INSERT INTO auth_resource_grants (session_id, resource_key)
        VALUES (${input.device}, ${input.key}) ON CONFLICT DO NOTHING`;
      } else {
        yield* sql`DELETE FROM auth_resource_grants WHERE session_id = ${input.device}
        AND resource_key = ${input.key}`;
      }
      return true;
    }),
  );
});

const accessibleResources = Effect.fn("DeviceResources.accessibleResources")(function* (
  sessionId: string,
  kind: "workspace" | "model",
  filter?: { readonly threadId?: string; readonly workspaceRoot?: string },
) {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  return yield* sql<{ instanceId: string; id: string }>`
    SELECT r.provider_instance_id AS instanceId, r.resource_id AS id
    FROM auth_resources r JOIN auth_sessions s ON s.session_id = ${sessionId}
    WHERE s.revoked_at IS NULL AND s.expires_at > ${now} AND r.kind = ${kind}
      AND (r.kind = 'model' OR EXISTS (
        SELECT 1 FROM projection_projects p WHERE p.project_id = r.resource_id AND p.deleted_at IS NULL
          AND (${filter?.workspaceRoot ?? null} IS NULL OR p.workspace_root = ${filter?.workspaceRoot ?? null})
      ))
      AND (${filter?.threadId ?? null} IS NULL OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads t WHERE t.thread_id = ${filter?.threadId ?? null}
          AND t.project_id = r.resource_id AND t.deleted_at IS NULL
      ))
      AND (r.owner_session_id = s.session_id OR (r.kind = 'model' AND r.public_model = 1)
        OR EXISTS (SELECT 1 FROM auth_resource_grants g
          WHERE g.resource_key = r.id AND g.session_id = s.session_id))
  `;
});

export const workspaceIds = Effect.fn("DeviceResources.workspaceIds")(function* (
  sessionId: string,
) {
  const rows = yield* accessibleResources(sessionId, "workspace");
  return new Set(rows.map((row) => row.id));
});

export const mayReadThread = (sessionId: string, threadId: string, workspaceRoot?: string) =>
  accessibleResources(sessionId, "workspace", {
    threadId,
    ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
  }).pipe(Effect.map((rows) => rows.length > 0));

export const mayReadWorkspaceRoot = (sessionId: string, workspaceRoot: string) =>
  accessibleResources(sessionId, "workspace", { workspaceRoot }).pipe(
    Effect.map((rows) => rows.length > 0),
  );

export const attachmentThread = Effect.fn("DeviceResources.attachmentThread")(function* (
  sessionId: string,
  attachmentId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const candidates = yield* sql<{ threadId: string }>`
    SELECT DISTINCT m.thread_id AS threadId
    FROM orchestration_v2_projection_messages m,
      json_each(m.payload_json -> '$.attachments') AS attachment
    WHERE attachment.value ->> '$.id' = ${attachmentId}
  `;
  return yield* Effect.findFirst(candidates, ({ threadId }) => mayReadThread(sessionId, threadId));
});

export const visibleProviders = Effect.fn("DeviceResources.visibleProviders")(function* (
  sessionId: string,
  providers: ReadonlyArray<ServerProvider>,
) {
  const rows = yield* accessibleResources(sessionId, "model");
  const keys = new Map<string, Set<string>>();
  for (const { instanceId, id } of rows) {
    const allowed = keys.get(instanceId) ?? new Set<string>();
    allowed.add(id);
    keys.set(instanceId, allowed);
  }
  return providers.flatMap((provider) => {
    const models = provider.models
      .filter((model) => keys.get(provider.instanceId)?.has(model.slug))
      .map(({ slug, name, isCustom, capabilities }) => ({ slug, name, isCustom, capabilities }));
    if (models.length === 0) return [];
    return [
      {
        instanceId: provider.instanceId,
        driver: provider.driver,
        ...(provider.displayName ? { displayName: provider.displayName } : {}),
        enabled: provider.enabled,
        installed: provider.installed,
        version: provider.version,
        status: provider.status,
        auth: { status: provider.auth.status },
        checkedAt: provider.checkedAt,
        models,
        slashCommands: [],
        skills: [],
      } satisfies ServerProvider,
    ];
  });
});
