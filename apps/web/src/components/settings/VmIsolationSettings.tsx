import {
  AuthProvidersManageScope,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettingsPatch,
  type VmSettings,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  InfoIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useState } from "react";

import { useEnvironmentsWithScope } from "../../state/session";
import { CommandBlock } from "../CommandBlock";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import {
  resolveVmImageStatus,
  resolveVmIsolation,
  resolveVmUnavailableReason,
} from "../vmIsolation.logic";
import { IntegerSettingField } from "./IntegerSettingField";
import { ScopedSwitch } from "./ScopedSwitch";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { type SettingsSearchItemId, useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { offersVmIsolation, vmSettingsReadOnlyReason } from "./VmIsolationSettings.logic";
import { VmMcpServersRow } from "./VmMcpServersSettings";

type VmNumberKey = "vcpuCount" | "memoryMib" | "diskGib" | "idleTimeoutMinutes";

function useUpdateVmSettings() {
  const updateSettings = useUpdateScopedSettings();
  return (
    patch: NonNullable<ServerSettingsPatch["vm"]>,
    options?: { readonly onFailed?: () => void },
  ) => updateSettings({ vm: patch }, options);
}

function VmNumberRow({
  id,
  settingKey,
  title,
  description,
  unit,
  labels,
  resetLabel,
  min,
  max,
  step,
}: {
  id: SettingsSearchItemId;
  settingKey: VmNumberKey;
  title: string;
  description: string;
  unit: string;
  labels: { readonly decrease: string; readonly input: string; readonly increase: string };
  resetLabel: string;
  min: number;
  max: number;
  step: number;
}) {
  const setting = useSearchableSetting();
  const value = useScopedSettings((settings) => settings.vm[settingKey]);
  const updateVmSettings = useUpdateVmSettings();
  const defaultValue: VmSettings[VmNumberKey] = DEFAULT_SERVER_SETTINGS.vm[settingKey];
  return (
    <SettingsRow
      {...setting(id)}
      title={title}
      description={description}
      serverScoped
      settingKeys={["vm"]}
      writeScope={AuthProvidersManageScope}
      resetAction={
        value !== defaultValue ? (
          <SettingResetButton
            ariaLabel={resetLabel}
            onClick={() => updateVmSettings({ [settingKey]: defaultValue })}
          />
        ) : null
      }
      control={
        <div className="flex items-center gap-2">
          <IntegerSettingField
            labels={labels}
            value={value}
            min={min}
            max={max}
            step={step}
            onCommit={(next, options) => updateVmSettings({ [settingKey]: next }, options)}
          />
          <span className="text-xs text-muted-foreground">{unit}</span>
        </div>
      }
    />
  );
}

type OfferedEnvironment = ReturnType<typeof useSettingsScope>["connectedEnvironments"][number];

/**
 * The switch that keeps VMs from starting below `isolated`. Turning it on is allowed on any host:
 * VM starts then fail with the isolation section's fix until the host can run them isolated.
 */
function VmRequireIsolationRow({ offered }: { offered: ReadonlyArray<OfferedEnvironment> }) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const required = useScopedSettings((settings) => settings.vm.vmRequireIsolation === true);
  const updateVmSettings = useUpdateVmSettings();
  const [confirmingOff, setConfirmingOff] = useState(false);
  // Servers that predate isolation levels have no such setting.
  if (!offered.some((environment) => environment.serverConfig?.vmAvailability?.isolation)) {
    return null;
  }
  return (
    <SettingsRow
      {...setting("vm-require-isolation")}
      serverScoped
      settingKeys={["vm"]}
      writeScope={AuthProvidersManageScope}
      description={gt`VMs never run contained, as your user: each runs isolated, as a user ID of its own. Turns on by itself once VMs can run isolated. While it's on and they can't, every VM start fails.`}
      control={
        <>
          <ScopedSwitch
            settingKeys={["vm"]}
            checked={required}
            onCheckedChange={(checked) =>
              checked ? updateVmSettings({ vmRequireIsolation: true }) : setConfirmingOff(true)
            }
            aria-label={gt`Require isolation for VMs`}
          />
          <AlertDialog open={confirmingOff} onOpenChange={setConfirmingOff}>
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  <T>Let VMs run contained?</T>
                </AlertDialogTitle>
                <AlertDialogDescription>
                  <T>
                    While the host can isolate VMs, they still run isolated. If it can't, new VMs
                    then start contained instead of failing: Firecracker runs as your user, and only
                    its sandbox stands between your files and a guest that escapes the VM.
                  </T>
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose render={<Button variant="outline" />}>
                  <T>Cancel</T>
                </AlertDialogClose>
                <Button
                  variant="destructive"
                  onClick={() => {
                    setConfirmingOff(false);
                    void updateVmSettings({ vmRequireIsolation: false });
                  }}
                >
                  <T>Allow contained VMs</T>
                </Button>
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
        </>
      }
    />
  );
}

/** How a server runs VM threads. Each project's network access lives on its Projects page. */
export function VmThreadsSettingsPanel() {
  const gt = useGT();
  const { scope, connectedEnvironments } = useSettingsScope();
  if (scope.kind === "project" || scope.kind === "checkout") {
    return (
      <SettingsScopeNotice target="environment">
        {gt`VM settings apply to a whole environment. Choose one to continue.`}
      </SettingsScopeNotice>
    );
  }
  const offered = connectedEnvironments.filter((environment) =>
    offersVmIsolation(environment.serverConfig?.vmAvailability),
  );
  return (
    <SettingsPageContainer>
      {offered.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {gt`This environment can't run VM threads.`}
        </p>
      ) : (
        <VmIsolationSection offered={offered} />
      )}
    </SettingsPageContainer>
  );
}

function VmIsolationSection({ offered }: { offered: ReadonlyArray<OfferedEnvironment> }) {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const { connectedEnvironments } = useSettingsScope();
  const worktreeMeansVm = useScopedSettings((settings) => settings.vm.worktreeMeansVm);
  const vmThreadsOnly = useScopedSettings((settings) => settings.vm.vmThreadsOnly);
  const syncUserConfig = useScopedSettings((settings) => settings.vm.syncUserConfig);
  const updateVmSettings = useUpdateVmSettings();
  const manageableIds = useEnvironmentsWithScope(connectedEnvironments, AuthProvidersManageScope);
  const readOnlyReason = vmSettingsReadOnlyReason(connectedEnvironments, manageableIds, m);
  const statuses = offered.map((environment) => {
    const availability = environment.serverConfig?.vmAvailability;
    const image = availability ? resolveVmImageStatus(availability, m) : null;
    const isolation =
      availability?.isolation === undefined ? null : resolveVmIsolation(availability.isolation, m);
    return {
      environmentId: environment.environmentId,
      label: environment.label,
      // An image no VM can start without is why the server isn't ready.
      reason:
        (availability ? resolveVmUnavailableReason(availability, m) : null) ??
        (image?.blocking === true ? image.message : null) ??
        (isolation?.blocking === true ? isolation.message : null),
      image: image?.blocking === true ? null : image,
      imageMissing: availability?.image?.status === "missing",
      isolation,
    };
  });

  return (
    <SettingsSection {...setting("vm-isolation")}>
      {readOnlyReason ? (
        <p className="px-3 py-2 text-sm text-muted-foreground sm:px-4">{readOnlyReason}</p>
      ) : null}
      <SettingsRow
        title={gt`Availability`}
        description={gt`Whether this server can start VM threads now. It checks again after a settings change, when an app connects, and when providers are refreshed.`}
        status={
          <ul className="space-y-1">
            {statuses.flatMap((status) => [
              <li key={status.environmentId} className="flex items-start gap-1.5">
                {status.reason === null ? (
                  <CircleCheckIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-success" />
                ) : (
                  <CircleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
                )}
                <span className="min-w-0 break-words">
                  {statuses.length > 1 ? `${status.label}: ` : null}
                  {status.reason ?? gt`Ready to run VM threads.`}
                </span>
              </li>,
              status.image === null ? null : (
                <li key={`${status.environmentId}:image`} className="flex items-start gap-1.5">
                  {status.image.problem ? (
                    <CircleAlertIcon
                      aria-hidden
                      className="mt-0.5 size-3.5 shrink-0 text-warning"
                    />
                  ) : status.imageMissing ? (
                    <InfoIcon
                      aria-hidden
                      className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                    />
                  ) : (
                    <RefreshCwIcon
                      aria-hidden
                      className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                    />
                  )}
                  <span className="min-w-0 break-words">
                    {statuses.length > 1 ? `${status.label}: ` : null}
                    {status.image.message}
                  </span>
                </li>
              ),
              status.isolation === null ? null : (
                <li key={`${status.environmentId}:isolation`} className="space-y-1.5">
                  <div className="flex items-start gap-1.5">
                    {status.isolation.blocking ? (
                      <CircleAlertIcon
                        aria-hidden
                        className="mt-0.5 size-3.5 shrink-0 text-warning"
                      />
                    ) : status.isolation.reason === null ? (
                      <ShieldCheckIcon
                        aria-hidden
                        className="mt-0.5 size-3.5 shrink-0 text-success"
                      />
                    ) : (
                      <InfoIcon
                        aria-hidden
                        className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                      />
                    )}
                    <span className="min-w-0 break-words">
                      {statuses.length > 1 ? `${status.label}: ` : null}
                      {/* Blocking, the availability line above already says VMs can't start. */}
                      {[
                        status.isolation.blocking ? null : status.isolation.message,
                        status.isolation.reason,
                        status.isolation.fixPrompt,
                      ]
                        .filter((part) => part !== null)
                        .join(" ")}
                    </span>
                  </div>
                  {status.isolation.fixCommand === null ? null : (
                    <CommandBlock command={status.isolation.fixCommand} />
                  )}
                </li>
              ),
            ])}
          </ul>
        }
      />
      <VmRequireIsolationRow offered={offered} />
      <SettingsRow
        {...setting("vm-threads-only")}
        serverScoped
        settingKeys={["vm"]}
        writeScope={AuthProvidersManageScope}
        description={gt`No agent on this server runs outside a VM, whoever starts it: this app, the mobile app, agents, workflows and scheduled tasks. New worktrees start as VM threads, threads in the project folder or a host worktree can't send messages, and a launch fails when the server, project or provider can't run a VM.`}
        control={
          <ScopedSwitch
            settingKeys={["vm"]}
            checked={vmThreadsOnly}
            onCheckedChange={(checked) => updateVmSettings({ vmThreadsOnly: Boolean(checked) })}
            aria-label={gt`Run agents only in VM threads`}
          />
        }
      />
      <SettingsRow
        {...setting("vm-worktree-means-vm")}
        serverScoped
        settingKeys={["vm"]}
        writeScope={AuthProvidersManageScope}
        description={gt`Every new worktree that apps without VM threads (such as the mobile app), agents, workflows and scheduled tasks ask this server for starts as a VM thread. Worktrees you start here stay on the host unless you choose New VM. A launch fails when the server, project or provider can't run a VM.`}
        control={
          <ScopedSwitch
            settingKeys={["vm"]}
            checked={worktreeMeansVm || vmThreadsOnly}
            disabled={vmThreadsOnly}
            onCheckedChange={(checked) => updateVmSettings({ worktreeMeansVm: Boolean(checked) })}
            aria-label={gt`Start every new worktree as a VM thread`}
          />
        }
      />
      <SettingsRow
        {...setting("vm-sync-user-config")}
        serverScoped
        settingKeys={["vm"]}
        writeScope={AuthProvidersManageScope}
        description={gt`Claude in VM threads sees your CLAUDE.md, skills and enabled plugins from its instance's config folder, read-only. Never settings.json, which holds hooks, permissions and environment values. The agent can read and send out what these files hold, so turn this off if they hold anything sensitive. Applies the next time a VM starts.`}
        control={
          <ScopedSwitch
            settingKeys={["vm"]}
            checked={syncUserConfig}
            onCheckedChange={(checked) => updateVmSettings({ syncUserConfig: Boolean(checked) })}
            aria-label={gt`Give VM threads your Claude config`}
          />
        }
      />
      <VmMcpServersRow />
      <VmNumberRow
        id="vm-vcpus"
        settingKey="vcpuCount"
        title={gt`vCPUs`}
        description={gt`Virtual CPUs for each VM. Applies the next time a VM starts.`}
        unit={gt`vCPUs`}
        labels={{
          decrease: gt`Decrease VM vCPUs`,
          input: gt`VM vCPUs`,
          increase: gt`Increase VM vCPUs`,
        }}
        resetLabel={gt`Reset VM vCPUs to default`}
        min={1}
        max={64}
        step={1}
      />
      <VmNumberRow
        id="vm-memory"
        settingKey="memoryMib"
        title={gt`Memory`}
        description={gt`Memory for each VM. Applies the next time a VM starts.`}
        unit="MiB"
        labels={{
          decrease: gt`Decrease VM memory`,
          input: gt`VM memory in MiB`,
          increase: gt`Increase VM memory`,
        }}
        resetLabel={gt`Reset VM memory to default`}
        min={512}
        max={1_048_576}
        step={512}
      />
      <VmNumberRow
        id="vm-disk"
        settingKey="diskGib"
        title={gt`Disk size`}
        description={gt`Size of a new VM's disk. Existing VMs keep theirs until you delete them.`}
        unit="GiB"
        labels={{
          decrease: gt`Decrease VM disk size`,
          input: gt`VM disk size in GiB`,
          increase: gt`Increase VM disk size`,
        }}
        resetLabel={gt`Reset VM disk size to default`}
        min={1}
        max={16_384}
        step={1}
      />
      <VmNumberRow
        id="vm-idle-timeout"
        settingKey="idleTimeoutMinutes"
        title={gt`Idle timeout`}
        description={gt`A VM with no agent, terminal or command running is saved and stops after this long. Shorter frees its memory sooner.`}
        unit={gt`minutes`}
        labels={{
          decrease: gt`Decrease VM idle timeout`,
          input: gt`VM idle timeout in minutes`,
          increase: gt`Increase VM idle timeout`,
        }}
        resetLabel={gt`Reset VM idle timeout to default`}
        min={1}
        max={10_080}
        step={1}
      />
    </SettingsSection>
  );
}
