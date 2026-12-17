import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { canMountDeviceWorkspace } from "./KnownWorkspaces.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.fn("makeTempDir")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3code-project-paths-",
  });
});

it.layer(layerTest)("WorkspacePathsLive", (it) => {
  it.effect(
    "allows service-account projects under /var without exposing the host or private state",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        if (path.sep !== "/") return;
        const home = "/var/lib/test-service";
        const baseDir = path.join(home, ".t3");
        const stateDir = path.join(baseDir, "userdata");
        const config = { baseDir, stateDir, secretsDir: path.join(stateDir, "secrets") };
        const allowed = (root: string) => canMountDeviceWorkspace(path, root, home, config);
        for (const name of ["workspace", "projects/thesis", ".t3/projects/paired"]) {
          expect(allowed(path.join(home, name))).toBe(true);
        }
        for (const root of [
          "/",
          "/var",
          "/var/lib",
          "/var/log",
          "/var/lib/another/workspace",
          home,
          baseDir,
          stateDir,
          config.secretsDir,
          path.join(home, "projects"),
          path.join(home, ".ssh"),
          path.join(home, ".codex"),
          path.join(home, "workspace-copy"),
          path.join(baseDir, "projects"),
          path.join(home, "projects/../.ssh"),
        ]) {
          expect(allowed(root)).toBe(false);
        }
      }),
  );
  describe("normalizeWorkspaceRoot", () => {
    it.effect("creates missing directories when createIfMissing is enabled", () =>
      Effect.gen(function* () {
        const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* makeTempDir();
        const path = yield* Path.Path;
        const missingPath = path.join(cwd, "nested", "new-project");

        const resolved = yield* workspacePaths.normalizeWorkspaceRoot(missingPath, {
          createIfMissing: true,
        });
        const stat = yield* fileSystem.stat(resolved);

        expect(resolved).toBe(missingPath);
        expect(stat.type).toBe("Directory");
      }),
    );
  });
});
