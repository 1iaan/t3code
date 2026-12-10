import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE auth_resources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL CHECK (kind IN ('workspace', 'model')),
      provider_instance_id TEXT NOT NULL DEFAULT '',
      resource_id TEXT NOT NULL CHECK (length(resource_id) > 0),
      owner_session_id TEXT REFERENCES auth_sessions(session_id) ON DELETE SET NULL,
      public_model INTEGER NOT NULL DEFAULT 0 CHECK (public_model IN (0, 1)),
      CHECK ((kind = 'model') = (provider_instance_id <> '')),
      CHECK (kind = 'model' OR public_model = 0),
      UNIQUE (kind, provider_instance_id, resource_id)
    )
  `;
  yield* sql`
    INSERT INTO auth_resources (kind, resource_id)
    SELECT 'workspace', project_id FROM projection_projects
  `;
  yield* sql`
    CREATE TRIGGER auth_register_workspace AFTER INSERT ON projection_projects
    BEGIN
      INSERT INTO auth_resources (kind, resource_id) VALUES ('workspace', NEW.project_id)
      ON CONFLICT DO NOTHING;
    END
  `;
  yield* sql`
    CREATE TABLE auth_pairing_resources (
      pairing_link_id TEXT NOT NULL REFERENCES auth_pairing_links(id) ON DELETE CASCADE,
      resource_key INTEGER NOT NULL REFERENCES auth_resources(id) ON DELETE CASCADE,
      PRIMARY KEY (pairing_link_id, resource_key)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE auth_resource_grants (
      session_id TEXT NOT NULL REFERENCES auth_sessions(session_id) ON DELETE CASCADE,
      resource_key INTEGER NOT NULL REFERENCES auth_resources(id) ON DELETE CASCADE,
      PRIMARY KEY (session_id, resource_key)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX idx_auth_resource_devices ON auth_resource_grants(resource_key, session_id)
  `;
  yield* sql`ALTER TABLE auth_pairing_links ADD COLUMN resource_scoped INTEGER NOT NULL DEFAULT 0`;
  yield* sql`
    ALTER TABLE auth_sessions ADD COLUMN pairing_link_id TEXT REFERENCES auth_pairing_links(id)
      ON DELETE SET NULL
  `;
  yield* sql`
    CREATE UNIQUE INDEX idx_auth_session_pairing_link ON auth_sessions(pairing_link_id)
    WHERE pairing_link_id IS NOT NULL
  `;
  yield* sql`
    CREATE TRIGGER auth_session_apply_pairing_resources AFTER INSERT ON auth_sessions
    WHEN NEW.pairing_link_id IS NOT NULL
    BEGIN
      UPDATE auth_pairing_links SET consumed_at = NEW.issued_at
      WHERE id = NEW.pairing_link_id AND resource_scoped = 1
        AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > NEW.issued_at;
      SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'Pairing link unavailable') END;
      INSERT INTO auth_resource_grants (session_id, resource_key)
      SELECT NEW.session_id, resource_key FROM auth_pairing_resources
      WHERE pairing_link_id = NEW.pairing_link_id;
      DELETE FROM auth_pairing_resources WHERE pairing_link_id = NEW.pairing_link_id;
    END
  `;
});
