// @effect-diagnostics nodeBuiltinImport:off - terminal identifiers are derived in the Node backend.
import * as NodeCrypto from "node:crypto";

const prefix = "device-terminal:";

export const terminalIdForDevice = (sessionId: string, terminalId: string) =>
  `${prefix}${sessionId}:${NodeCrypto.createHash("sha256").update(terminalId).digest("hex")}`;
