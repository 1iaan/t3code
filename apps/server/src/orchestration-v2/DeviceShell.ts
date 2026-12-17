import { ProjectId } from "@t3tools/contracts";
import { ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION } from "./ProjectionStore.ts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { workspaceIds } from "../auth/DeviceResources.ts";
import * as Events from "../persistence/OrchestrationEventStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as Threads from "./ThreadManagementService.ts";

export const snapshot = Effect.fn("DeviceShell.snapshot")(function* (
  sessionId: string,
  location?: "archive",
) {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* Threads.ThreadManagementService;
  const events = yield* Events.OrchestrationEventStore;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const allowed = Array.from(yield* workspaceIds(sessionId), (id) => ProjectId.make(id));
      const shells = yield* Effect.forEach(allowed, (projectId) =>
        threads.getShellSnapshot({ projectId, ...(location ? { location } : {}) }),
      );
      return {
        schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
        snapshotSequence: yield* events.latestApplicationSequence,
        projects: allowed.length ? yield* projects.listShells({ projectIds: allowed }) : [],
        threads: shells.flatMap((s) => s.threads),
        archivedThreads: shells.flatMap((s) => s.archivedThreads),
      };
    }),
  );
});
