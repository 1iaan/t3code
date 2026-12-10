import type { ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { resourceMode } from "../auth/DeviceResources.ts";

export const usesDeviceCodexSandbox = Effect.fn("DeviceCodexSandbox.isEnabled")(function* (
  instanceId: ProviderInstanceId,
) {
  if ((yield* HostProcess.Platform) !== "linux" || !(yield* resourceMode)) return false;
  const sharedInstance = yield* Config.option(
    Config.String("T3CODE_DEVICE_RESOURCE_CODEX_INSTANCE"),
  );
  return Option.contains(sharedInstance, instanceId);
});

export const deviceCodexHomeDirectory = "device-codex";
const sandboxHome = "/codex";
const sandboxTemp = "/tmp/device-codex";
const profile = "t3_device_workspace";

export function deviceCodexAppServerArgs(input: {
  readonly workspace: string;
  readonly home: string;
  readonly binary: string;
  readonly emptyConfig: string;
}): string[] {
  const workspace = JSON.stringify(input.workspace);
  const config = [
    'approval_policy="never"',
    'web_search="disabled"',
    'history.persistence="none"',
    'cli_auth_credentials_store="file"',
    `sqlite_home=${JSON.stringify(sandboxTemp)}`,
    `log_dir=${JSON.stringify(sandboxTemp)}`,
    `projects={${workspace}={trust_level="untrusted"}}`,
    `default_permissions="${profile}"`,
    `permissions.${profile}.filesystem={":minimal"="read",${workspace}="write"}`,
    `permissions.${profile}.network.enabled=false`,
    'shell_environment_policy.inherit="none"',
    'shell_environment_policy.set.PATH="/usr/bin:/bin"',
    "features.hooks=false",
    "features.apps=false",
    "features.plugins=false",
    "features.multi_agent=false",
    "features.multi_agent_v2=false",
    "agents.enabled=false",
    "features.memories=false",
    "memories.generate_memories=false",
    "memories.use_memories=false",
  ];
  return [
    "--die-with-parent",
    "--unshare-all",
    // The app-server needs inference network access. The permission profile removes it from tools.
    "--share-net",
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind",
    "/bin",
    "/bin",
    "--ro-bind",
    "/lib",
    "/lib",
    "--ro-bind-try",
    "/lib64",
    "/lib64",
    "--ro-bind-try",
    "/etc/ssl/certs",
    "/etc/ssl/certs",
    "--ro-bind-try",
    "/etc/resolv.conf",
    "/etc/resolv.conf",
    "--ro-bind-try",
    "/etc/hosts",
    "/etc/hosts",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--dir",
    sandboxTemp,
    "--bind",
    input.home,
    sandboxHome,
    // The shared authentication file must be replaceable on refresh. Keep native history
    // and memory storage private to this app-server even though its authentication is shared.
    "--tmpfs",
    `${sandboxHome}/sessions`,
    "--tmpfs",
    `${sandboxHome}/archived_sessions`,
    "--tmpfs",
    `${sandboxHome}/memories`,
    "--ro-bind",
    input.emptyConfig,
    `${sandboxHome}/config.toml`,
    "--ro-bind",
    input.emptyConfig,
    `${sandboxHome}/history.jsonl`,
    "--bind",
    input.workspace,
    input.workspace,
    "--chdir",
    input.workspace,
    "--setenv",
    "HOME",
    sandboxTemp,
    "--setenv",
    "CODEX_HOME",
    sandboxHome,
    "--setenv",
    "PATH",
    "/usr/bin:/bin",
    "--",
    input.binary,
    "app-server",
    "--strict-config",
    "--listen",
    "stdio://",
    ...config.flatMap((value) => ["-c", value]),
  ];
}
