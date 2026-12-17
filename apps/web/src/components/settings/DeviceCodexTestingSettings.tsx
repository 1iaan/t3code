import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useResourceSharing } from "./useResourceSharing";

export function DeviceCodexTestingSettings({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const { query, update, pending } = useResourceSharing(environmentId);
  const enabled = query.data?.codexTestEnabled;
  if (enabled === undefined) return null;

  async function save(value: boolean) {
    if (!(await update({ action: "codex-test", enabled: value }))) {
      toastManager.add(
        stackedThreadToast({ type: "error", title: gt`Could not update Codex testing` }),
      );
    }
  }

  return (
    <SettingsSection title={gt`Codex testing`}>
      <SettingsRow
        title={gt`Enable administrator Codex testing`}
        control={
          <Switch
            checked={enabled}
            disabled={pending}
            aria-label={gt`Enable administrator Codex testing`}
            onCheckedChange={(value) => void save(value)}
          />
        }
      />
    </SettingsSection>
  );
}
