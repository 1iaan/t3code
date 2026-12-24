import {
  AuthAccessWriteScope,
  AuthSessionId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { mayStartCodexTest } from "./DeviceExecution.ts";
import * as DeviceResources from "./DeviceResources.ts";

const provider = (instanceId: string) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("acpRegistry"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-01T00:00:00.000Z",
    models: [{ slug: "same-model", name: "Same model", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    runtimePaths: { homePath: "/private-provider-home", shadowHomePath: null },
  }) satisfies ServerProvider;

it.effect("filters catalog access by provider instance and active session", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const device = AuthSessionId.make("device-b");
    const issued = yield* DateTime.now;
    const now = DateTime.formatIso(issued);
    const expires = DateTime.formatIso(DateTime.add(issued, { days: 1 }));
    const input = [provider("first"), provider("second")];
    yield* sql`
      INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
      VALUES (${device}, ${DeviceResources.resourceDeviceSubject}, '[]', 'browser-session-cookie', ${now}, ${expires})
    `;
    yield* DeviceResources.registerCatalog(input);
    expect(yield* DeviceResources.visibleProviders(device, input)).toEqual([]);
    yield* sql`
      INSERT INTO auth_resource_grants (session_id, resource_key)
      SELECT ${device}, id FROM auth_resources WHERE provider_instance_id = 'second'
    `;
    const granted = yield* DeviceResources.visibleProviders(device, input);
    expect(granted.map(({ instanceId, models }) => [instanceId, models[0]?.slug])).toEqual([
      ["second", "same-model"],
    ]);
    expect(granted[0]).not.toHaveProperty("runtimePaths");
    yield* sql`UPDATE auth_resources SET public_model = 1 WHERE provider_instance_id = 'first'`;
    expect(
      (yield* DeviceResources.visibleProviders(device, input)).map((item) => item.instanceId),
    ).toEqual(["first", "second"]);
    yield* sql`UPDATE auth_sessions SET revoked_at = ${now} WHERE session_id = ${device}`;
    expect(yield* DeviceResources.visibleProviders(device, input)).toEqual([]);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("binds a rendered chart to its completed tool, thread and live workspace grant", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const issued = yield* DateTime.now;
    const now = DateTime.formatIso(issued);
    const expires = DateTime.formatIso(DateTime.add(issued, { days: 1 }));
    const id = "thread-a-00000000-0000-4000-8000-000000000003-html";
    for (const session of ["owner", "viewer"]) {
      yield* sql`INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
        VALUES (${session}, ${DeviceResources.resourceDeviceSubject}, '[]', 'browser-session-cookie', ${now}, ${expires})`;
    }
    yield* sql`INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES ('p', 'Test', '/test', '[]', ${now}, ${now})`;
    yield* sql`INSERT INTO auth_resources (kind, resource_id, owner_session_id)
      VALUES ('workspace', 'p', 'owner')`;
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      VALUES ('thread-a', 'p', 'Test', 'codex', 'default', 'default', ${now}, ${now}, '{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json, inline_work_output)
      VALUES ('item', 'thread-a', 1, 'dynamic_tool', 'completed', ${now},
        json_object('toolName','t3-code.html_render','output',json_object('htmlRender',
          json_object('attachmentId', ${id}, 'title','Chart','height',300))), 1)`;
    const read = DeviceResources.mayReadHtmlRender;
    expect(yield* read("owner", id)).toBe(true);
    expect(yield* read("viewer", id)).toBe(false);
    yield* sql`INSERT INTO auth_resource_grants (session_id, resource_key)
      SELECT 'viewer', id FROM auth_resources WHERE kind = 'workspace' AND resource_id = 'p'`;
    expect(yield* read("viewer", id)).toBe(true);
    yield* sql`DELETE FROM auth_resource_grants WHERE session_id = 'viewer'`;
    expect(yield* read("viewer", id)).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = 'failed'`;
    expect(yield* read("owner", id)).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = 'completed',
      payload_json = json_set(payload_json, '$.toolName', 'other')`;
    expect(yield* read("owner", id)).toBe(false);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("checks that a resource owner is still paired before changing shares", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const owner = AuthSessionId.make("device-owner");
    const recipient = AuthSessionId.make("device-recipient");
    const issued = yield* DateTime.now;
    const now = DateTime.formatIso(issued);
    const expires = DateTime.formatIso(DateTime.add(issued, { days: 1 }));
    for (const device of [owner, recipient]) {
      yield* sql`
        INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
        VALUES (${device}, ${DeviceResources.resourceDeviceSubject}, '[]', 'browser-session-cookie',
          ${now}, ${expires})
      `;
    }
    const [resource] = yield* sql<{ id: number }>`
      INSERT INTO auth_resources (kind, provider_instance_id, resource_id, owner_session_id)
      VALUES ('workspace', '', 'workspace', ${owner}) RETURNING id
    `;
    const principal = {
      sessionId: owner,
      subject: DeviceResources.resourceDeviceSubject,
      scopes: new Set<never>(),
    };
    const share = {
      action: "share",
      key: resource!.id,
      device: recipient,
      enabled: true,
    } as const;
    expect(yield* DeviceResources.change(principal, share)).toBe(true);
    expect(yield* DeviceResources.change(principal, { ...share, enabled: false })).toBe(true);
    yield* sql`UPDATE auth_sessions SET revoked_at = ${now} WHERE session_id = ${owner}`;
    expect(yield* DeviceResources.change(principal, share)).toBe(false);
    expect(
      yield* sql`SELECT 1 FROM auth_resource_grants WHERE resource_key = ${share.key}`,
    ).toEqual([]);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect(
  "creators and administrators can grant runnable models and failed batches roll back",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const admin = AuthSessionId.make("admin");
      const recipient = AuthSessionId.make("recipient");
      const otherDevice = AuthSessionId.make("other");
      const issued = yield* DateTime.now;
      const now = DateTime.formatIso(issued);
      const expires = DateTime.formatIso(DateTime.add(issued, { days: 1 }));
      const subject = DeviceResources.resourceDeviceSubject;
      const adminSubject = "administrative-bootstrap";
      for (const [sessionId, sessionSubject] of [
        [admin, adminSubject],
        [recipient, subject],
        [otherDevice, subject],
      ]) {
        yield* sql`
        INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
        VALUES (${sessionId}, ${sessionSubject}, '["access:write"]', 'browser-session-cookie', ${now}, ${expires})
      `;
      }
      const adminPrincipal = {
        sessionId: admin,
        subject: adminSubject,
        scopes: new Set([AuthAccessWriteScope]),
      };
      const devicePrincipal = {
        sessionId: recipient,
        subject,
        scopes: new Set([AuthAccessWriteScope]),
      };
      const catalog = [provider("first"), { ...provider("second"), displayName: "Replay demo" }];
      const available = [catalog[1]!];
      yield* DeviceResources.registerCatalog(catalog);
      const snapshot = yield* DeviceResources.read(adminPrincipal, catalog, available);
      expect(snapshot.resources.find((item) => item.instanceId === "first")?.model?.grantable).toBe(
        false,
      );
      const resource = snapshot.resources.find((item) => item.instanceId === "second")!;
      expect(resource).toMatchObject({
        name: "Same model",
        model: { id: "same-model", providerName: "Replay demo", grantable: true },
      });
      const grant = {
        action: "share",
        key: resource.key,
        device: recipient,
        enabled: true,
      } as const;
      expect(yield* DeviceResources.change(adminPrincipal, grant, [])).toBe(false);
      const otherAdmin = AuthSessionId.make("other-admin");
      yield* sql`INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
      VALUES (${otherAdmin}, ${adminSubject}, '["access:write"]', 'browser-session-cookie', ${now}, ${expires})`;
      const second = { ...adminPrincipal, sessionId: otherAdmin };
      expect(yield* DeviceResources.change(second, grant, available)).toBe(true);
      expect(yield* DeviceResources.change(second, { ...grant, enabled: false })).toBe(true);
      expect((yield* DeviceResources.read(second, catalog, available)).resources).toHaveLength(2);
      const third = provider("third");
      const instance = { driver: third.driver };
      yield* DeviceResources.recordProviderEdit(otherAdmin, third.instanceId, undefined, instance);
      yield* DeviceResources.registerCatalog([third]);
      const created = (yield* DeviceResources.read(second, [third])).resources.find(
        (r) => r.instanceId === third.instanceId,
      )!;
      expect(created).toMatchObject({ owner: otherAdmin, canManage: true });
      expect(
        yield* DeviceResources.change(adminPrincipal, { ...grant, key: created.key }, [third]),
      ).toBe(true);
      yield* DeviceResources.recordProviderEdit(otherAdmin, third.instanceId, instance, undefined);
      expect(
        (yield* DeviceResources.read(second, [third])).resources.some(
          (r) => r.instanceId === third.instanceId,
        ),
      ).toBe(false);
      expect(
        yield* DeviceResources.change(
          adminPrincipal,
          {
            action: "batch",
            changes: [grant, { ...grant, key: -1 }],
          },
          available,
        ),
      ).toBe(false);
      expect(yield* DeviceResources.visibleProviders(recipient, catalog)).toEqual([]);
      expect(yield* DeviceResources.change(adminPrincipal, grant, available)).toBe(true);
      expect(
        (yield* DeviceResources.visibleProviders(recipient, catalog)).map(
          (item) => item.instanceId,
        ),
      ).toEqual(["second"]);

      expect((yield* DeviceResources.read(devicePrincipal, catalog)).resources[0]?.canManage).toBe(
        false,
      );
      expect(
        yield* DeviceResources.change(
          devicePrincipal,
          { ...grant, device: otherDevice },
          available,
        ),
      ).toBe(false);
      expect(
        yield* DeviceResources.change(
          devicePrincipal,
          { action: "public", key: resource.key, enabled: true },
          available,
        ),
      ).toBe(false);
      expect(yield* DeviceResources.change(adminPrincipal, { ...grant, enabled: false })).toBe(
        true,
      );
      expect(yield* DeviceResources.visibleProviders(recipient, catalog)).toEqual([]);
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("keeps each device's provider private, even when the model slug matches", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const a = AuthSessionId.make("a");
    const b = AuthSessionId.make("b");
    const c = AuthSessionId.make("c");
    const admin = AuthSessionId.make("admin");
    const issued = yield* DateTime.now;
    const now = DateTime.formatIso(issued);
    const expires = DateTime.formatIso(DateTime.add(issued, { days: 1 }));
    const subject = DeviceResources.resourceDeviceSubject;
    const actor = (sessionId: typeof a) => ({ sessionId, subject, scopes: new Set<never>() });
    for (const id of [a, b, c]) {
      yield* sql`INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
        VALUES (${id}, ${subject}, '[]', 'browser-session-cookie', ${now}, ${expires})`;
    }
    const weekly = {
      id: "secondary",
      kind: "weekly",
      label: "Weekly",
      usedPercent: 35,
      resetsAt: "2026-12-07T00:00:00.000Z",
    } as const;
    const first = {
      ...provider("first"),
      usageLimits: {
        checkedAt: now,
        windows: [weekly],
        credentialFingerprint: "owner-credential",
        resetCredits: { availableCount: 1, nextCreditId: "owner-credit" },
        externalUsage: { label: "Billing", url: "https://example.org/private" },
      },
    };
    const second = provider("second");
    const catalog = [first, second];
    yield* DeviceResources.recordProviderEdit(a, first.instanceId, undefined, {
      driver: first.driver,
    });
    yield* DeviceResources.recordProviderEdit(b, second.instanceId, undefined, {
      driver: second.driver,
    });
    yield* DeviceResources.registerCatalog(catalog);
    const all = yield* DeviceResources.read(
      {
        sessionId: admin,
        subject: "administrative-bootstrap",
        scopes: new Set([AuthAccessWriteScope]),
      },
      catalog,
    );
    expect(all.resources.map((r) => r.owner)).toEqual([a, b]);
    const mine = yield* DeviceResources.read(actor(a), catalog);
    expect(mine.resources).toHaveLength(1);
    expect(yield* DeviceResources.visibleProviders(c, catalog)).toEqual([]);
    const grant = {
      action: "share",
      key: mine.resources[0]!.key,
      device: b,
      enabled: true,
    } as const;
    expect(yield* DeviceResources.change(actor(a), grant, catalog)).toBe(true);
    const visible = yield* DeviceResources.visibleProviders(b, catalog);
    expect(visible.map((p) => p.instanceId)).toEqual(["first", "second"]);
    expect(visible[0]?.usageLimits).toEqual({ checkedAt: now, windows: [weekly] });
    expect((yield* DeviceResources.visibleProviders(a, catalog))[0]?.usageLimits).toEqual(
      first.usageLimits,
    );
    expect(visible[0]).not.toHaveProperty("runtimePaths");
    expect(yield* DeviceResources.ownedProviderIds(b)).toEqual(new Set(["second"]));
    expect(yield* DeviceResources.change(actor(b), { ...grant, device: c }, catalog)).toBe(false);
    expect(yield* DeviceResources.change(actor(a), { ...grant, enabled: false })).toBe(true);
    expect((yield* DeviceResources.visibleProviders(b, catalog)).map((p) => p.instanceId)).toEqual([
      "second",
    ]);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it("assigns an independent Codex login on creation and preserves it on edits", () => {
  const instanceId = ProviderInstanceId.make("codex_a");
  const instance = {
    driver: ProviderDriverKind.make("codex"),
    config: { setupMode: "existing", homePath: "/other", shadowHomePath: "/other" },
  };
  const first = DeviceResources.withDeviceCodexHome(
    { operation: "create", instanceId, instance },
    undefined,
    "/private/first",
  );
  expect(first).toMatchObject({
    instance: { config: { homePath: "/private/first", shadowHomePath: "" } },
  });
  if (first.operation === "remove") throw new Error("Expected a new account");
  const edited = DeviceResources.withDeviceCodexHome(
    { operation: "upsert", instanceId, instance },
    first.instance,
    "/private/next",
  );
  expect(edited).toMatchObject({ instance: { config: { homePath: "/private/first" } } });
});

const codexEnvironment = (demo: boolean) =>
  ConfigProvider.layer(
    ConfigProvider.fromEnv({
      env: {
        T3CODE_DEVICE_RESOURCE_ACL: "true",
        ...(demo ? { T3CODE_DEVICE_RESOURCE_REPLAY: "true" } : {}),
      },
    }),
  );

it.effect("only the Replay demo gates administrator Codex turns, including continuations", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const admin = {
      sessionId: AuthSessionId.make("admin"),
      subject: "administrative-bootstrap",
      scopes: new Set([AuthAccessWriteScope]),
    };
    const now = yield* DateTime.now;
    yield* sql`INSERT INTO auth_sessions (session_id,subject,scopes,method,issued_at,expires_at)
        VALUES (${admin.sessionId},${admin.subject},'[]','browser-session-cookie',${DateTime.formatIso(now)},${DateTime.formatIso(DateTime.add(now, { days: 1 }))})`;
    const start = mayStartCodexTest(ProviderInstanceId.make("codex"));
    const toggle = (enabled: boolean) =>
      DeviceResources.change(admin, { action: "codex-test", enabled });
    expect(yield* start.pipe(Effect.provide(codexEnvironment(false)))).toBe(true);
    expect(
      (yield* DeviceResources.read(admin).pipe(Effect.provide(codexEnvironment(false))))
        .codexTestEnabled,
    ).toBeUndefined();
    expect(yield* toggle(true).pipe(Effect.provide(codexEnvironment(false)))).toBe(false);
    expect(yield* start).toBe(false);
    expect(yield* toggle(true)).toBe(true);
    expect(yield* start).toBe(true);
    expect(yield* toggle(false)).toBe(true);
    expect(yield* start).toBe(false);
  }).pipe(Effect.provide([ServerSettings.layerTest(), Sqlite.layerMemory, codexEnvironment(true)])),
);
