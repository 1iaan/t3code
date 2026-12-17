import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A missing or expired creator must never turn a model into another user's property.
  // Empty model_id is the provider default. Explicit custom models override that default.
  yield* sql`
    CREATE TABLE auth_model_creators (
      instance_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      creator_id TEXT NOT NULL,
      PRIMARY KEY (instance_id, model_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    INSERT INTO auth_model_creators
    SELECT provider_instance_id, resource_id, owner_session_id FROM auth_resources
    WHERE kind = 'model' AND owner_session_id IS NOT NULL
  `;
});
