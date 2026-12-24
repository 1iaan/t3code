import {
  AuthAccessWriteScope,
  PROVIDER_DISPLAY_NAMES,
  type AuthResourceChange,
  type AuthResourceSnapshot,
  type EnvironmentSessionPrincipalShape,
  type ServerProvider,
  type ProviderInstanceConfig,
  type ProviderInstanceMutation,
} from "@t3tools/contracts";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  parseAttachmentFileExtension,
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";

type Principal = Pick<EnvironmentSessionPrincipalShape, "sessionId" | "subject" | "scopes">;

export const resourceDeviceSubject = "resource-paired-device";
export const legacyPairedSubject = "one-time-token";
export const resourceMode = Config.Boolean("T3CODE_DEVICE_RESOURCE_ACL").pipe(
  Config.withDefault(false),
);

// Only the isolated Replay demo gates real Codex tests. Normal ACL servers run native turns.
export const codexTestMode = Effect.gen(function* () {
  return (
    (yield* resourceMode) &&
    (yield* Config.Boolean("T3CODE_DEVICE_RESOURCE_REPLAY").pipe(Config.withDefault(false)))
  );
});

const administratorSubjects = [
  "administrative-bootstrap",
  "desktop-bootstrap",
  "reusable-dev-token",
  "reusable-dev-token-child",
];

export const isAdministrator = (principal: Principal) =>
  principal.scopes.has(AuthAccessWriteScope) && administratorSubjects.includes(principal.subject);

const encodeModelKeys = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
);
const decodeGrantIds = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));
function customSlugs(instance: ProviderInstanceConfig | undefined) {
  const config = instance?.config;
  if (
    !config ||
    typeof config !== "object" ||
    !("customModels" in config) ||
    !Array.isArray(config.customModels)
  )
    return new Set<string>();
  return new Set<string>(
    config.customModels.flatMap((model) => {
      const slug = typeof model === "string" ? model : model?.slug;
      return typeof slug === "string" && slug.trim() ? [slug.trim()] : [];
    }),
  );
}

// Never let a new paired account fall back to the service user's Codex login.
export function withDeviceCodexHome(
  mutation: ProviderInstanceMutation,
  previous: ProviderInstanceConfig | undefined,
  newHome: string,
): ProviderInstanceMutation {
  if (mutation.operation === "remove" || mutation.instance.driver !== "codex") return mutation;
  const next = mutation.instance.config;
  const prior = previous?.driver === "codex" ? previous.config : undefined;
  const homePath =
    prior &&
    typeof prior === "object" &&
    "homePath" in prior &&
    typeof prior.homePath === "string" &&
    prior.homePath
      ? prior.homePath
      : newHome;
  return {
    ...mutation,
    instance: {
      ...mutation.instance,
      config: { ...(next && typeof next === "object" ? next : {}), homePath, shadowHomePath: "" },
    },
  };
}

// Called by the authenticated settings writer. Reading the model catalog cannot claim ownership.
export const recordProviderEdit = Effect.fn("DeviceResources.recordProviderEdit")(function* (
  creator: string,
  instanceId: string,
  previous: ProviderInstanceConfig | undefined,
  next: ProviderInstanceConfig | undefined,
) {
  const sql = yield* SqlClient.SqlClient;
  if (!next || (previous && previous.driver !== next.driver)) {
    yield* sql`DELETE FROM auth_resources WHERE kind='model' AND provider_instance_id=${instanceId}`;
    yield* sql`DELETE FROM auth_model_creators WHERE instance_id=${instanceId}`;
    if (!next) return;
  }
  if (!previous || previous.driver !== next.driver) {
    yield* sql`INSERT INTO auth_model_creators VALUES (${instanceId}, '', ${creator}) ON CONFLICT(instance_id, model_id) DO UPDATE SET creator_id = excluded.creator_id`;
  }
  const before = customSlugs(previous?.driver === next.driver ? previous : undefined);
  const after = customSlugs(next);
  for (const slug of before) {
    if (after.has(slug)) continue;
    yield* sql`DELETE FROM auth_resources WHERE kind='model' AND provider_instance_id=${instanceId} AND resource_id=${slug}`;
    yield* sql`DELETE FROM auth_model_creators WHERE instance_id=${instanceId} AND model_id=${slug}`;
  }
  for (const slug of after) {
    if (!before.has(slug))
      yield* sql`INSERT INTO auth_model_creators VALUES (${instanceId}, ${slug}, ${creator}) ON CONFLICT DO NOTHING`;
  }
});

export const registerCatalog = Effect.fn("DeviceResources.registerCatalog")(function* (
  providers: ReadonlyArray<ServerProvider>,
) {
  const sql = yield* SqlClient.SqlClient;
  // Imported and built-in instances have no settings writer. Only an unambiguous
  // bootstrap owner may manage them. Persist that attribution across later pairings.
  yield* sql`
    INSERT INTO auth_model_creators (instance_id, model_id, creator_id)
    SELECT DISTINCT value ->> 0, '', bootstrap.creator FROM json_each(${encodeModelKeys(providers.map((p) => [p.instanceId, ""] as const))})
    CROSS JOIN (
      SELECT min(session_id) AS creator FROM auth_sessions
      WHERE ${sql.in("subject", administratorSubjects)}
        AND EXISTS (SELECT 1 FROM json_each(scopes) WHERE value = ${AuthAccessWriteScope})
      HAVING count(*) = 1
    ) bootstrap WHERE true ON CONFLICT DO NOTHING
  `;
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

// Use the same creator resolution for the editor and every mutation, including revocation.
export const creatorProjection = (sql: SqlClient.SqlClient) => sql`
  SELECT r.*, COALESCE(r.owner_session_id, specific.creator_id, provider.creator_id) AS creator
  FROM auth_resources r
  LEFT JOIN auth_model_creators specific ON r.kind='model' AND specific.instance_id=r.provider_instance_id AND specific.model_id=r.resource_id
  LEFT JOIN auth_model_creators provider ON r.kind='model' AND provider.instance_id=r.provider_instance_id AND provider.model_id=''
`;

export const read = Effect.fn("DeviceResources.read")(function* (
  principal: Principal,
  providers: ReadonlyArray<ServerProvider> = [],
  grantableProviders: ReadonlyArray<ServerProvider> = providers,
) {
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
      COALESCE(p.title, r.resource_id) AS name, r.creator AS owner,
      r.public_model AS publicModel,
      CASE WHEN ${Number(admin)} OR r.creator = ${principal.sessionId} THEN (
        SELECT json_group_array(g.session_id) FROM auth_resource_grants g
        JOIN auth_sessions s ON s.session_id = g.session_id
        WHERE g.resource_key = r.id AND s.revoked_at IS NULL AND s.expires_at > ${now}
      ) ELSE '[]' END AS grants
    FROM (${creatorProjection(sql)}) r LEFT JOIN projection_projects p
      ON r.kind = 'workspace' AND p.project_id = r.resource_id
    WHERE (r.kind = 'model' OR (p.project_id IS NOT NULL AND p.deleted_at IS NULL))
      AND (${Number(admin)} OR r.creator = ${principal.sessionId} OR r.public_model = 1
        OR EXISTS (SELECT 1 FROM auth_resource_grants g WHERE g.resource_key = r.id
          AND g.session_id = ${principal.sessionId}))
    ORDER BY r.kind, r.provider_instance_id, name, r.id
  `;
  const canManage = (row: (typeof rows)[number]) => admin || row.owner === principal.sessionId;
  const legacyPairs = yield* resourceMode.pipe(Effect.orElseSucceed(() => false));
  const devices =
    admin || rows.some(canManage)
      ? yield* sql<{ id: string; label: string }>`
        SELECT session_id AS id, COALESCE(NULLIF(client_label,''), client_browser, client_device_type, '') AS label
        FROM auth_sessions WHERE session_id <> ${principal.sessionId} AND revoked_at IS NULL AND expires_at > ${now}
          AND (subject = ${resourceDeviceSubject} OR (${Number(legacyPairs)} = 1 AND subject = ${legacyPairedSubject})) ORDER BY label, id
      `
      : [];
  const catalog = new Map<string, ServerProvider>(
    providers.map((provider) => [provider.instanceId, provider]),
  );
  const ranks = new Map<string, Map<string, number>>(
    grantableProviders.map((provider) => [
      provider.instanceId,
      new Map(provider.models.map((model, index) => [model.slug, index])),
    ]),
  );
  const rank = (row: (typeof rows)[number]) => ranks.get(row.instanceId)?.get(row.name);
  // Keep workspace order and match the provider editor, with retired grants last.
  const ordered = [...rows].sort(
    (a, b) =>
      a.kind.localeCompare(b.kind) ||
      a.instanceId.localeCompare(b.instanceId) ||
      (rank(a) ?? Number.MAX_SAFE_INTEGER) - (rank(b) ?? Number.MAX_SAFE_INTEGER),
  );
  return {
    administrator: admin,
    ...(admin && (yield* codexTestMode.pipe(Effect.orElseSucceed(() => false)))
      ? { codexTestEnabled: yield* codexTestEnabled() }
      : {}),
    devices,
    resources: ordered.map((row) => {
      const provider = catalog.get(row.instanceId);
      const catalogModel = provider?.models.find((model) => model.slug === row.name);
      return {
        key: row.key,
        kind: row.kind,
        instanceId: row.instanceId,
        name: catalogModel?.name ?? row.name,
        ...(row.kind === "model"
          ? {
              model: {
                id: row.name,
                providerName: provider
                  ? (provider.displayName ??
                    PROVIDER_DISPLAY_NAMES[provider.driver] ??
                    row.instanceId)
                  : row.instanceId,
                grantable: canManage(row) && rank(row) !== undefined,
              },
            }
          : {}),
        owner: canManage(row) ? row.owner : null,
        publicModel: row.publicModel === 1,
        canManage: canManage(row),
        grants: decodeGrantIds(row.grants),
      };
    }),
  } satisfies AuthResourceSnapshot;
});

export const change = Effect.fn("DeviceResources.change")(function* (
  principal: Principal,
  input: AuthResourceChange,
  providers: ReadonlyArray<ServerProvider> = [],
) {
  const sql = yield* SqlClient.SqlClient;
  const admin = isAdministrator(principal);
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const now = DateTime.formatIso(yield* DateTime.now);
        const [session] = yield* sql`SELECT 1 FROM auth_sessions
        WHERE session_id = ${principal.sessionId} AND revoked_at IS NULL AND expires_at > ${now}
          AND (subject = ${principal.subject}
            OR (subject = ${legacyPairedSubject} AND ${principal.subject} = ${resourceDeviceSubject}))`;
        if (!session) return false;

        if (input.action === "codex-test") {
          if (!admin || !(yield* codexTestMode.pipe(Effect.orElseSucceed(() => false))))
            return false;
          yield* sql`UPDATE auth_resource_policy SET codex_test_enabled = ${Number(input.enabled)} WHERE singleton = 1`;
          return true;
        }
        const legacyPairs = yield* resourceMode.pipe(Effect.orElseSucceed(() => false));
        const edits = input.action === "batch" ? input.changes : [input];
        for (const edit of edits) {
          if (!(yield* applyEdit(edit))) return yield* Effect.fail({ _tag: "EditDenied" as const });
        }
        return true;

        function* applyEdit(input: (typeof edits)[number]) {
          const [resource] = yield* sql<{
            kind: "workspace" | "model";
            instanceId: string;
            modelId: string;
            creator: string | null;
          }>`
        SELECT kind, provider_instance_id AS instanceId, resource_id AS modelId, creator FROM (${creatorProjection(sql)})
        WHERE id = ${input.key}
          AND (creator = ${principal.sessionId} OR ${Number(admin)})
      `;
          if (!resource) return false;
          if (
            resource.kind === "model" &&
            input.enabled &&
            !providers.some(
              (provider) =>
                provider.instanceId === resource.instanceId &&
                provider.models.some((model) => model.slug === resource.modelId),
            )
          )
            return false;
          if (input.action === "public") {
            if (!admin) return false;
            const rows =
              yield* sql`UPDATE auth_resources SET public_model = ${Number(input.enabled)}
        WHERE id = ${input.key} AND kind = 'model' RETURNING id`;
            return rows.length === 1;
          }
          if (input.device === resource.creator || input.device === principal.sessionId)
            return false;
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
        }
      }),
    )
    .pipe(Effect.catchTags({ EditDenied: () => Effect.succeed(false) }));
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
    FROM (${creatorProjection(sql)}) r JOIN auth_sessions s ON s.session_id = ${sessionId}
    WHERE s.revoked_at IS NULL AND s.expires_at > ${now} AND r.kind = ${kind}
      AND (r.kind = 'model' OR EXISTS (
        SELECT 1 FROM projection_projects p WHERE p.project_id = r.resource_id AND p.deleted_at IS NULL
          AND (${filter?.workspaceRoot ?? null} IS NULL OR p.workspace_root = ${filter?.workspaceRoot ?? null})
      ))
      AND (${filter?.threadId ?? null} IS NULL OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads t WHERE t.thread_id = ${filter?.threadId ?? null}
          AND t.project_id = r.resource_id AND t.deleted_at IS NULL
      ))
      AND (r.creator = s.session_id OR (r.kind = 'model' AND r.public_model = 1)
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

const decodeRenderItem = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ toolName: Schema.String, output: Schema.Unknown })),
);

// A render is a tool result, not a message upload. Match the same reference as the
// timeline, and never let a copied reference in another thread convey access.
export const mayReadHtmlRender = Effect.fn("DeviceResources.mayReadHtmlRender")(function* (
  sessionId: string,
  attachmentId: string,
) {
  if (parseAttachmentFileExtension(attachmentId) !== "html") return false;
  const segment = parseThreadSegmentFromAttachmentId(attachmentId);
  if (segment === null || segment === "pending") return false;
  const sql = yield* SqlClient.SqlClient;
  const items = yield* sql<{ threadId: string; payload: string }>`
    SELECT thread_id AS threadId, payload_json AS payload
    FROM orchestration_v2_projection_turn_items
    WHERE type = 'dynamic_tool' AND status = 'completed' AND inline_work_output = 1
      AND instr(payload_json, ${attachmentId}) > 0
  `;
  for (const row of items) {
    if (toSafeThreadAttachmentSegment(row.threadId) !== segment) continue;
    const item = decodeRenderItem(row.payload);
    if (
      Option.isSome(item) &&
      htmlRenderFromToolItem(item.value)?.attachmentId === attachmentId &&
      (yield* mayReadThread(sessionId, row.threadId))
    ) return true;
  }
  return false;
});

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

export const ownedProviderIds = Effect.fn("DeviceResources.ownedProviderIds")(function* (
  sessionId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ id: string }>`
    SELECT instance_id AS id FROM auth_model_creators
    WHERE model_id = '' AND creator_id = ${sessionId}
  `;
  return new Set(rows.map((row) => row.id));
});

// Sharing a model exposes its account's quota, never credentials, credit actions or sign-in links.
function sharedUsageLimits(provider: ServerProvider) {
  const limits = provider.usageLimits;
  if (!limits) return {};
  return {
    usageLimits: {
      checkedAt: limits.checkedAt,
      windows: limits.windows,
      ...(limits.zeroSpendCap !== undefined ? { zeroSpendCap: limits.zeroSpendCap } : {}),
      ...(limits.unavailable ? { unavailable: { reason: limits.unavailable.reason } } : {}),
    },
  };
}

export const visibleProviders = Effect.fn("DeviceResources.visibleProviders")(function* (
  sessionId: string,
  providers: ReadonlyArray<ServerProvider>,
) {
  const owned = yield* ownedProviderIds(sessionId);
  const rows = yield* accessibleResources(sessionId, "model");
  const keys = new Map<string, Set<string>>();
  for (const { instanceId, id } of rows) {
    const allowed = keys.get(instanceId) ?? new Set<string>();
    allowed.add(id);
    keys.set(instanceId, allowed);
  }
  const missing = providers.filter(
    (provider) =>
      owned.has(provider.instanceId) &&
      provider.models.some((model) => !keys.get(provider.instanceId)?.has(model.slug)),
  );
  if (missing.length > 0) yield* registerCatalog(missing);
  return providers.flatMap((provider): ServerProvider[] => {
    // Native sign-in needs the owner's provider even before it publishes any models.
    if (owned.has(provider.instanceId)) return [provider];
    const models = provider.models
      .filter((model) => keys.get(provider.instanceId)?.has(model.slug))
      .map(({ slug, name, isCustom, capabilities }) => ({ slug, name, isCustom, capabilities }));
    if (models.length === 0) return [];
    return [
      {
        instanceId: provider.instanceId,
        driver: provider.driver,
        ...(provider.displayName ? { displayName: provider.displayName } : {}),
        ...(provider.accentColor ? { accentColor: provider.accentColor } : {}),
        enabled: provider.enabled,
        installed: provider.installed,
        version: provider.version,
        status: provider.status,
        auth: { status: provider.auth.status },
        checkedAt: provider.checkedAt,
        ...sharedUsageLimits(provider),
        models,
        slashCommands: [],
        skills: [],
      } satisfies ServerProvider,
    ];
  });
});
