// @effect-diagnostics nodeBuiltinImport:off - terminal identifiers are derived in the Node backend.
import * as NodeCrypto from "node:crypto";

const prefix = "device-terminal:";

export const isDeviceTerminal = (terminalId: string) => terminalId.startsWith(prefix);

export const terminalIdForDevice = (sessionId: string, terminalId: string) =>
  `${prefix}${sessionId}:${NodeCrypto.createHash("sha256").update(terminalId).digest("hex")}`;

export function workspaceShellArgs(workspace: string): string[] {
  return [
    "--die-with-parent",
    "--unshare-all",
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
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--bind",
    workspace,
    "/workspace",
    "--chdir",
    "/workspace",
    "--setenv",
    "HOME",
    "/tmp",
    "--setenv",
    "PATH",
    "/usr/bin:/bin",
    "--setenv",
    "TERM",
    "xterm-256color",
    "/bin/sh",
  ];
}
