import {
  AuthSessionId,
  type AuthResourceChange,
  type AuthResourceSnapshot,
  type EnvironmentId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import {
  BotIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FolderIcon,
  MonitorIcon,
  UsersIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useResourceSharing } from "./useResourceSharing";

type Resource = AuthResourceSnapshot["resources"][number];
type Device = AuthResourceSnapshot["devices"][number];
type Edit = Extract<AuthResourceChange, { action: "batch" }>["changes"][number];
type Target =
  | { kind: "workspace"; workspace: Resource }
  | { kind: "device"; device: Device }
  | { kind: "public" };

function AccessRow({
  icon,
  title,
  detail,
  summary,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  detail?: string;
  summary: string;
  onClick?: (() => void) | undefined;
}) {
  return (
    <button
      type="button"
      disabled={!onClick}
      onClick={onClick}
      className="flex w-full min-w-0 items-center gap-3 px-4 py-3 text-start text-sm outline-none first:rounded-t-xl last:rounded-b-xl enabled:cursor-pointer enabled:hover:bg-muted/45 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <span className="text-muted-foreground [&_svg]:size-4">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium">{title}</span>
        {detail && (
          <span className="mt-0.5 block truncate text-xs text-muted-foreground">{detail}</span>
        )}
      </span>
      <span className="max-w-[44%] truncate text-xs text-muted-foreground">{summary}</span>
      {onClick && <ChevronRightIcon className="size-3.5 text-muted-foreground" />}
    </button>
  );
}

function groupModels(models: ReadonlyArray<Resource>, search: string) {
  const term = search.trim().toLowerCase();
  const groups = new Map<string, Resource[]>();
  for (const model of models) {
    if (
      term &&
      ![model.name, model.model?.id, model.model?.providerName ?? model.instanceId].some((value) =>
        value?.toLowerCase().includes(term),
      )
    )
      continue;
    const items = groups.get(model.instanceId) ?? [];
    items.push(model);
    groups.set(model.instanceId, items);
  }
  return groups;
}

function SharedAgent({
  name,
  models,
  searching,
}: {
  name: string;
  models: ReadonlyArray<Resource>;
  searching: boolean;
}) {
  const gt = useGT();
  const [collapsed, setCollapsed] = useState(false);
  const open = searching || !collapsed;
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        disabled={searching}
        onClick={() => setCollapsed(!collapsed)}
        className="flex w-full min-w-0 items-center gap-2.5 px-4 py-3 text-start text-sm outline-none enabled:cursor-pointer enabled:hover:bg-muted/35 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <BotIcon className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate font-medium">{name}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{gt`${{ count: models.length }} models`}</span>
        <span className="ms-auto shrink-0 text-xs text-muted-foreground">{gt`Use only`}</span>
        <ChevronDownIcon
          className={cn("size-3.5 shrink-0 text-muted-foreground", !open && "-rotate-90")}
        />
      </button>
      {open && (
        <ul aria-label={name} className="ms-6 me-4 mb-3 space-y-0.5 border-s border-border/70 ps-4">
          {models.map((model) => (
            <li key={model.key} className="flex min-w-0 items-center gap-2 py-1.5 text-sm">
              <span className="min-w-0 break-words">{model.name}</span>
              {model.publicModel && (
                <span className="ms-auto shrink-0 text-xs text-muted-foreground">{gt`All devices`}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function DeviceResourceSettings({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const { query, pending, update } = useResourceSharing(environmentId);
  const [agents, setAgents] = useState(false);
  const [search, setSearch] = useState("");
  const [target, setTarget] = useState<Target | null>(null);
  const snapshot = query.data;
  const title = gt`Device resource access`;
  const refresh = (
    <Button
      size="icon-sm"
      variant="ghost-muted"
      aria-label={gt`Refresh`}
      disabled={pending || query.isPending}
      onClick={query.refresh}
    >
      <RefreshCwIcon />
    </Button>
  );
  if (!snapshot)
    return (
      <SettingsSection title={title} headerAction={refresh}>
        <SettingsRow title={query.error ? gt`Could not load resource access` : gt`Loading…`} />
      </SettingsSection>
    );

  const { devices, resources, administrator } = snapshot;
  const workspaces = resources.filter((r) => r.kind === "workspace");
  const owned = resources.filter((r) => r.kind === "model" && r.canManage);
  const received = resources.filter((r) => r.kind === "model" && !r.canManage);
  const canGrant = administrator || owned.length > 0;
  const publicCount = owned.filter((r) => r.publicModel).length;
  const matches = (value: string) => value.toLowerCase().includes(search.trim().toLowerCase());
  const label = (device: Device) => device.label || gt`Paired device`;
  const deviceName = (device: Device) =>
    devices.some((d) => d.id !== device.id && d.label === device.label)
      ? label(device) + " · " + device.id.slice(-6)
      : label(device);
  const receivedGroups = agents ? groupModels(received, search) : new Map<string, Resource[]>();
  const sharedRows = [...receivedGroups].map(([instance, models]) => (
    <SharedAgent
      key={instance}
      name={models[0]!.model?.providerName ?? instance}
      models={models}
      searching={Boolean(search.trim())}
    />
  ));
  const rows = agents
    ? canGrant
      ? devices
          .filter((d) => matches(deviceName(d)))
          .map((device) => {
            const assigned = owned.filter((m) => m.publicModel || m.grants.includes(device.id));
            const count = assigned.length;
            return (
              <AccessRow
                key={device.id}
                icon={<MonitorIcon />}
                title={deviceName(device)}
                detail={
                  count
                    ? [...new Set(assigned.map((m) => m.model?.providerName ?? m.instanceId))].join(
                        " · ",
                      )
                    : gt`No models assigned`
                }
                summary={gt`${{ count }} models`}
                onClick={() => setTarget({ kind: "device", device })}
              />
            );
          })
      : sharedRows
    : workspaces
        .filter((r) => matches(r.name))
        .map((workspace) => {
          const names = devices
            .filter((d) => workspace.grants.includes(d.id) && d.id !== workspace.owner)
            .map(deviceName);
          const count = names.length;
          return (
            <AccessRow
              key={workspace.key}
              title={workspace.name}
              icon={<FolderIcon />}
              detail={
                workspace.canManage
                  ? count
                    ? names.join(" · ")
                    : gt`Not shared`
                  : gt`Shared with you`
              }
              summary={workspace.canManage ? gt`${{ count }} devices` : gt`Use only`}
              onClick={
                workspace.canManage ? () => setTarget({ kind: "workspace", workspace }) : undefined
              }
            />
          );
        });
  const total = agents ? (canGrant ? devices.length : 0) + received.length : workspaces.length;
  return (
    <SettingsSection id="device-resource-access" title={title} headerAction={refresh}>
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
        <div className="inline-flex gap-0.5 rounded-lg bg-muted/70 p-0.5">
          {[false, true].map((value) => (
            <button
              key={String(value)}
              type="button"
              aria-pressed={agents === value}
              className={cn(
                "flex cursor-pointer items-center gap-1.5 rounded-md px-3 py-1 text-sm font-medium text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&_svg]:size-3.5",
                agents === value && "bg-background text-foreground shadow-xs",
              )}
              onClick={() => {
                setAgents(value);
                setSearch("");
              }}
            >
              {value ? <BotIcon /> : <FolderIcon />}
              {value ? gt`Agents` : gt`Workspaces`}
            </button>
          ))}
        </div>
        {agents && administrator ? (
          <Button size="sm" variant="ghost-muted" onClick={() => setTarget({ kind: "public" })}>
            <UsersIcon />
            {gt`All devices`} · {gt`${{ count: publicCount }} models`}
          </Button>
        ) : null}
        {total > 6 && (
          <Input
            className="h-7 w-40"
            placeholder={gt`Search`}
            aria-label={gt`Search`}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        )}
      </div>
      {rows.length || (canGrant && sharedRows.length > 0) ? (
        rows
      ) : (
        <SettingsRow
          title={
            search
              ? gt`No results`
              : !agents
                ? gt`No workspaces available`
                : canGrant
                  ? gt`No paired devices`
                  : gt`No models assigned`
          }
        />
      )}
      {canGrant && sharedRows.length > 0 && (
        <div>
          <h3 className="px-4 pt-3 text-xs font-medium text-muted-foreground">{gt`Shared with you`}</h3>
          {sharedRows}
        </div>
      )}
      {target && (
        <GrantEditor
          target={target}
          devices={devices}
          models={owned}
          deviceName={deviceName}
          pending={pending}
          onClose={() => setTarget(null)}
          update={update}
        />
      )}
    </SettingsSection>
  );
}

function GrantEditor({
  target,
  devices,
  models,
  deviceName,
  pending,
  onClose,
  update,
}: {
  target: Target;
  devices: ReadonlyArray<Device>;
  models: ReadonlyArray<Resource>;
  deviceName: (device: Device) => string;
  pending: boolean;
  onClose: () => void;
  update: (input: AuthResourceChange) => Promise<boolean>;
}) {
  const gt = useGT();
  const [changes, setChanges] = useState(new Map<string, Edit>());
  const [failed, setFailed] = useState(false);
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const [filter, setFilter] = useState("");
  const term = filter.trim().toLowerCase();
  const workspace = target.kind === "workspace" ? target.workspace : null;
  const device = target.kind === "device" ? target.device : null;
  const global = target.kind === "public";
  const title = workspace?.name ?? (device ? deviceName(device) : gt`All devices`);
  const candidates = devices.filter((d) => d.id !== workspace?.owner);
  const active = (m: Resource) =>
    global ? m.publicModel : Boolean(device && m.grants.includes(device.id));
  const locked = (m: Resource) => !global && m.publicModel;
  const checked = (m: Resource) => locked(m) || (changes.get(String(m.key))?.enabled ?? active(m));
  const groups = groupModels(
    models.filter((m) => m.model?.grantable || active(m) || locked(m)),
    term,
  );
  function toggleModels(items: ReadonlyArray<Resource>, enabled: boolean) {
    const next = new Map(changes);
    for (const m of items) {
      if (locked(m) || (enabled && !m.model?.grantable && !active(m))) continue;
      const key = String(m.key);
      if (enabled === active(m)) next.delete(key);
      else if (device)
        next.set(key, {
          action: "share",
          device: AuthSessionId.make(device.id),
          key: m.key,
          enabled,
        });
      else if (global) next.set(key, { action: "public", key: m.key, enabled });
    }
    setChanges(next);
  }
  async function save() {
    if (!changes.size || pending) return;
    setFailed(false);
    if (!(await update({ action: "batch", changes: [...changes.values()] }))) {
      setFailed(true);
      return;
    }
    toastManager.add(stackedThreadToast({ type: "success", title: gt`Device access updated` }));
    onClose();
  }
  const count = changes.size;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="break-words">{title}</DialogTitle>
          <DialogDescription>
            {workspace
              ? gt`Choose the devices that can see and open this workspace.`
              : global
                ? gt`Selected models are available to all current and future paired devices. Direct grants are kept.`
                : gt`Select models this device can use. It cannot edit or share them.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {(workspace ? candidates.length : models.length) > 10 && (
            <Input
              className="mb-3"
              value={filter}
              placeholder={gt`Search`}
              aria-label={gt`Search`}
              onChange={(event) => setFilter(event.target.value)}
            />
          )}
          <div className="divide-y divide-border/60 rounded-xl border border-border/70">
            {workspace ? (
              <>
                {candidates.length === 0 && (
                  <p className="p-4 text-sm text-muted-foreground">
                    <T>No other paired devices</T>
                  </p>
                )}
                {term && !candidates.some((d) => deviceName(d).toLowerCase().includes(term)) && (
                  <p className="p-4 text-sm text-muted-foreground">{gt`No results`}</p>
                )}
                {candidates
                  .filter((d) => deviceName(d).toLowerCase().includes(term))
                  .map((d) => {
                    const before = workspace.grants.includes(d.id);
                    return (
                      <label
                        key={d.id}
                        className="flex cursor-pointer items-center gap-3 px-3 py-3 text-sm hover:bg-muted/35"
                      >
                        <Checkbox
                          checked={changes.get(d.id)?.enabled ?? before}
                          disabled={pending}
                          onCheckedChange={(enabled) => {
                            const next = new Map(changes);
                            if (enabled === before) next.delete(d.id);
                            else
                              next.set(d.id, {
                                action: "share",
                                device: AuthSessionId.make(d.id),
                                key: workspace.key,
                                enabled,
                              });
                            setChanges(next);
                          }}
                        />
                        <MonitorIcon className="size-4 text-muted-foreground" />
                        <span className="min-w-0 truncate">{deviceName(d)}</span>
                      </label>
                    );
                  })}
              </>
            ) : groups.size === 0 ? (
              <p className="p-4 text-sm text-muted-foreground">
                {term ? gt`No results` : <T>No models you created are available to share.</T>}
              </p>
            ) : (
              [...groups].map(([instance, items]) => {
                const selected = items.filter(checked).length;
                const editable = items.filter((m) => !locked(m) && m.model?.grantable);
                const all = editable.length > 0 && editable.every(checked);
                const name = items[0]!.model?.providerName ?? instance;
                const open = Boolean(term) || !collapsed.has(instance);
                return (
                  <div key={instance}>
                    <div className="flex items-center gap-2.5 px-3 py-2.5">
                      <Checkbox
                        aria-label={gt`Select all models from ${{ name }}`}
                        disabled={pending || !editable.length}
                        checked={all}
                        indeterminate={!all && selected > 0}
                        onCheckedChange={() => toggleModels(editable, !all)}
                      />
                      <button
                        type="button"
                        onClick={() => {
                          const next = new Set(collapsed);
                          if (open) next.add(instance);
                          else next.delete(instance);
                          setCollapsed(next);
                        }}
                        disabled={Boolean(term)}
                        aria-expanded={open}
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        <BotIcon className="size-4 text-muted-foreground" />
                        <span className="truncate">{name}</span>
                        <span className="ms-auto text-xs font-normal text-muted-foreground tabular-nums">
                          {selected} / {items.length}
                        </span>
                        <ChevronDownIcon
                          className={cn("size-3.5 text-muted-foreground", !open && "-rotate-90")}
                        />
                      </button>
                    </div>
                    {open && (
                      <div className="mb-2 ms-5 border-s border-border/60 ps-3 pe-2">
                        {items.map((m) => (
                          <label
                            key={m.key}
                            className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-2 text-sm hover:bg-muted/40"
                          >
                            <Checkbox
                              checked={checked(m)}
                              disabled={pending || locked(m)}
                              aria-label={m.name}
                              onCheckedChange={(enabled) => toggleModels([m], enabled)}
                            />
                            <span className="min-w-0 truncate">{m.name}</span>
                            {locked(m) || !m.model?.grantable ? (
                              <span className="ms-auto text-xs text-muted-foreground">
                                {locked(m) ? gt`All devices` : gt`Unavailable`}
                              </span>
                            ) : null}
                          </label>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
          {failed && (
            <p role="alert" className="mt-3 text-sm text-destructive">
              <T>Nothing was saved. Refresh the list and try again.</T>
            </p>
          )}
        </DialogPanel>
        <DialogFooter variant="bare">
          <span className="me-auto self-center text-xs text-muted-foreground">
            {count ? gt`${{ count }} changes` : null}
          </span>
          <Button variant="outline" disabled={pending} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button disabled={!count || pending} onClick={() => void save()}>
            {pending ? gt`Saving…` : gt`Save changes`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
