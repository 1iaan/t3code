import { type AuthResourceChange, type EnvironmentId } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { useState } from "react";
import { authEnvironment } from "~/state/auth";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

export function useResourceSharing(environmentId: EnvironmentId) {
  const query = useEnvironmentQuery(
    authEnvironment.resources({ environmentId, input: null }),
    useMessages(),
  );
  const change = useAtomCommand(authEnvironment.changeResource, { reportFailure: false });
  const [saving, setSaving] = useState(false);

  async function update(input: AuthResourceChange) {
    if (saving) return false;
    setSaving(true);
    const result = await change({ environmentId, input });
    if (result._tag === "Success") query.refresh();
    setSaving(false);
    return result._tag === "Success";
  }

  return { query, update, pending: saving };
}
