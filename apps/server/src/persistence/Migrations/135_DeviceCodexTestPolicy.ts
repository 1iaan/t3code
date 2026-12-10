import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE auth_resource_policy (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      codex_test_enabled INTEGER NOT NULL CHECK (codex_test_enabled IN (0, 1))
    )
  `;
  yield* sql`INSERT INTO auth_resource_policy VALUES (1, 0)`;
});
