import {
  AuthAccessWriteScope,
  type AuthResourceChange,
  type AuthResourceSnapshot,
  type EnvironmentSessionPrincipalShape,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

type Principal = Pick<EnvironmentSessionPrincipalShape, "sessionId" | "subject" | "scopes">;

export const resourceDeviceSubject = "resource-paired-device";

export const isAdministrator = (principal: Principal) =>
  principal.scopes.has(AuthAccessWriteScope) &&
  [
    "administrative-bootstrap",
    "desktop-bootstrap",
    "reusable-dev-token",
    "reusable-dev-token-child",
  ].includes(principal.subject);

export const registerCatalog = Effect.fn("DeviceResources.registerCatalog")(function* (
  providers: ReadonlyArray<ServerProvider>,
) {
  const sql = yield* SqlClient.SqlClient;
  const models = providers.flatMap((provider) =>
    provider.models.map((model) => [provider.instanceId, model.slug]),
  );
  yield* sql`
    INSERT INTO auth_resources (kind, provider_instance_id, resource_id)
    SELECT 'model', value ->> 0, value ->> 1 FROM json_each(${JSON.stringify(models)})
    WHERE true ON CONFLICT (kind, provider_instance_id, resource_id) DO NOTHING
  `;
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
  const devices =
    admin || rows.some((row) => canManage(row.owner))
      ? yield* sql<{ id: string; label: string }>`
        SELECT session_id AS id, COALESCE(client_label, client_browser, client_device_type) AS label
        FROM auth_sessions WHERE revoked_at IS NULL AND expires_at > ${now}
          AND subject = ${resourceDeviceSubject} ORDER BY label, id
      `
      : [];
  return {
    administrator: admin,
    devices,
    resources: rows.map((row) => ({
      key: row.key,
      kind: row.kind,
      instanceId: row.instanceId,
      name: row.name,
      owner: row.owner,
      publicModel: row.publicModel === 1,
      canManage: canManage(row.owner),
      grants: JSON.parse(row.grants) as string[],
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
      const resource = yield* sql`SELECT 1 FROM auth_resources WHERE id = ${input.key}
      AND (${Number(admin)} OR owner_session_id = ${principal.sessionId})`;
      if (!resource.length) return false;
      if (input.action === "public") {
        if (!admin) return false;
        const rows = yield* sql`UPDATE auth_resources SET public_model = ${Number(input.enabled)}
        WHERE id = ${input.key} AND kind = 'model' RETURNING id`;
        return rows.length === 1;
      }
      const target = yield* sql`SELECT 1 FROM auth_sessions WHERE session_id = ${input.device}
      AND subject = ${resourceDeviceSubject} AND revoked_at IS NULL AND expires_at > ${now}`;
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

export const workspaceIds = Effect.fn("DeviceResources.workspaceIds")(function* (
  sessionId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ id: string }>`
    SELECT r.resource_id AS id FROM auth_resources r
    WHERE r.kind = 'workspace' AND (r.owner_session_id = ${sessionId} OR EXISTS
      (SELECT 1 FROM auth_resource_grants g WHERE g.resource_key = r.id AND g.session_id = ${sessionId}))
  `;
  return new Set(rows.map((row) => row.id));
});
