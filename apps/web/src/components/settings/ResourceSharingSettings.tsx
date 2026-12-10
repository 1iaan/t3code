import { AuthSessionId, type AuthResourceChange, type AuthResourceModel } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { authEnvironment } from "~/state/auth";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { SettingsPageContainer } from "./settingsLayout";

function modelValue(model: AuthResourceModel) {
  return JSON.stringify([model.instanceId, model.modelId]);
}

export function ResourceSharingSettings() {
  const environmentId = usePrimaryEnvironmentId();
  const query = useEnvironmentQuery(
    environmentId ? authEnvironment.resources({ environmentId, input: null }) : null,
  );
  const change = useAtomCommand(authEnvironment.changeResource);
  const [kind, setKind] = useState<"workspace" | "model">("workspace");
  const [selectedResource, setSelectedResource] = useState<number | AuthResourceModel>();
  const [modelToCreate, setModelToCreate] = useState<string>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const gt = useGT();
  const choices = query.data?.resources.filter((r) => r.kind === kind) ?? [];
  const selected =
    choices.find((resource) =>
      typeof selectedResource === "object"
        ? resource.instanceId === selectedResource.instanceId &&
          resource.name === selectedResource.modelId
        : resource.key === selectedResource,
    ) ?? choices[0];
  const creatableModels = query.data?.creatableModels ?? [];
  const newModel =
    creatableModels.find((model) => modelValue(model) === modelToCreate) ?? creatableModels[0];
  async function update(input: AuthResourceChange) {
    if (!environmentId) return;
    setPending(true);
    const result = await change({ environmentId, input });
    setFailed(result._tag !== "Success");
    if (result._tag === "Success" && input.action === "create-model") {
      setSelectedResource({ instanceId: input.instanceId, modelId: input.modelId });
      setModelToCreate(undefined);
    }
    query.refresh();
    setPending(false);
  }
  return (
    <SettingsPageContainer>
      <h2 className="text-lg font-semibold">
        <T>Resource sharing</T>
      </h2>
      <div className="flex gap-2">
        <Button
          aria-pressed={kind === "workspace"}
          variant={kind === "workspace" ? "default" : "outline"}
          onClick={() => setKind("workspace")}
        >
          <T>Workspaces</T>
        </Button>
        <Button
          aria-pressed={kind === "model"}
          variant={kind === "model" ? "default" : "outline"}
          onClick={() => setKind("model")}
        >
          <T>Models</T>
        </Button>
      </div>
      {query.data?.codexTestEnabled !== undefined ? (
        <label className="flex items-center gap-2">
          <Checkbox
            disabled={pending}
            checked={query.data.codexTestEnabled}
            onCheckedChange={(checked) =>
              void update({ action: "codex-test", enabled: checked === true })
            }
          />
          <T>Enable administrator Codex testing</T>
        </label>
      ) : null}
      {kind === "model" && newModel ? (
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid gap-1">
            <T>Model to create</T>
            <select
              disabled={pending}
              value={modelValue(newModel)}
              onChange={(event) => setModelToCreate(event.target.value)}
            >
              {creatableModels.map((model) => (
                <option key={modelValue(model)} value={modelValue(model)}>
                  {model.providerName} / {model.name}
                </option>
              ))}
            </select>
          </label>
          <Button
            disabled={pending}
            onClick={() =>
              void update({
                action: "create-model",
                instanceId: newModel.instanceId,
                modelId: newModel.modelId,
              })
            }
          >
            <T>Create model</T>
          </Button>
        </div>
      ) : null}
      {query.error ? (
        <p role="alert">{query.error}</p>
      ) : selected ? (
        <section className="grid gap-3">
          <select
            aria-label={gt`Resource`}
            value={selected.key}
            onChange={(e) => setSelectedResource(Number(e.target.value))}
          >
            {choices.map((r) => (
              <option key={r.key} value={r.key}>
                {[r.instanceId, r.name].filter(Boolean).join(" / ")}
              </option>
            ))}
          </select>
          <p>
            <T>Creator</T> ·{" "}
            {query.data?.devices.find((d) => d.id === selected.owner)?.label ??
              selected.owner ??
              gt`Administrator`}
          </p>
          {selected.kind === "model" && (query.data?.administrator || selected.publicModel) ? (
            <label className="flex items-center gap-2">
              <Checkbox
                disabled={pending || !query.data?.administrator}
                checked={selected.publicModel}
                onCheckedChange={(checked) =>
                  void update({ action: "public", key: selected.key, enabled: checked === true })
                }
              />
              <T>Available to all paired devices</T>
            </label>
          ) : null}
          {selected.canManage
            ? query.data?.devices
                .filter((d) => d.id !== selected.owner)
                .map((device) => (
                  <label key={device.id} className="flex items-center gap-2">
                    <Checkbox
                      disabled={pending}
                      checked={selected.grants.includes(device.id)}
                      onCheckedChange={(checked) =>
                        void update({
                          action: "share",
                          key: selected.key,
                          device: AuthSessionId.make(device.id),
                          enabled: checked === true,
                        })
                      }
                    />
                    {device.label} · {device.id.slice(-8)}
                  </label>
                ))
            : null}
        </section>
      ) : (
        <p>{query.isPending ? gt`Loading…` : gt`No shared resources`}</p>
      )}
      {failed ? (
        <p role="alert">
          <T>Could not update sharing.</T>
        </p>
      ) : null}
    </SettingsPageContainer>
  );
}
