import type { ProviderInstanceId } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { resourceMode } from "../auth/DeviceResources.ts";

export const isSharedCodexInstance = Effect.fn("SharedCodex.isEnabled")(function* (
  instanceId: ProviderInstanceId,
) {
  if (!(yield* resourceMode)) return false;
  const sharedInstance = yield* Config.option(
    Config.String("T3CODE_DEVICE_RESOURCE_CODEX_INSTANCE"),
  );
  return Option.contains(sharedInstance, instanceId);
});

// Keep shared conversations out of the provider's local memory without replacing
// its executable, login, environment or native permission policy.
export const sharedCodexArgs = (args: ReadonlyArray<string>) => [
  ...args,
  "-c",
  "features.memories=false",
  "-c",
  "memories.generate_memories=false",
  "-c",
  "memories.use_memories=false",
];
