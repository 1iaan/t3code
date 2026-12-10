import {
  AuthSessionId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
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
      VALUES ('model', 'provider', 'model', ${owner}) RETURNING id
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
