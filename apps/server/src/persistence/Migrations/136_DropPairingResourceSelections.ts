import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TRIGGER auth_session_apply_pairing_resources`;
  yield* sql`DROP INDEX idx_auth_session_pairing_link`;
  yield* sql`ALTER TABLE auth_sessions DROP COLUMN pairing_link_id`;
  yield* sql`ALTER TABLE auth_pairing_links DROP COLUMN resource_scoped`;
  yield* sql`DROP TABLE auth_pairing_resources`;
});
