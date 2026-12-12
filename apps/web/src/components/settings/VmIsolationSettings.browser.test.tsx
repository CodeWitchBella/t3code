import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import type { EnvironmentPresentation } from "../../state/environments";

const environmentId = EnvironmentId.make("vm-host");
const FIX_COMMAND = 'sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 "$USER"';
const config = Schema.decodeSync(ServerConfig)({
  environment: {
    environmentId,
    label: "Desk",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "1.0.0",
    orchestrationProtocolVersion: 2,
    capabilities: {},
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie"],
    sessionCookieName: "t3_session",
  },
  cwd: "/workspace/vm",
  keybindingsConfigPath: "/workspace/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/workspace/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
  },
  settings: { vm: { vmRequireIsolation: true } },
  vmAvailability: {
    available: true,
    // Required, a host without subids refuses every VM.
    isolation: { reason: "subids-missing", fixCommand: FIX_COMMAND },
  },
});
const environments: EnvironmentPresentation[] = [
  {
    environmentId,
    label: "Desk",
    displayUrl: "http://localhost:12345",
    relayManaged: false,
    pinned: false,
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId,
        label: "Desk",
        httpBaseUrl: "http://localhost:12345",
        wsBaseUrl: "ws://localhost:12345/ws",
      }),
      profile: Option.none(),
      enabled: true,
    },
    connection: { phase: "connected", error: null, traceId: null },
    refusedRouteIds: [],
    serverConfig: config,
  },
];
const state = vi.hoisted(() => ({ updateSettings: vi.fn() }));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments,
    presentationById: new Map(),
  }),
  usePrimaryEnvironmentId: () => environmentId,
  usePrimaryEnvironment: () => environments[0]!,
  readEnvironment: () => environments[0]!,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set([environmentId]),
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: () => new Map([[environmentId, config]]),
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.updateSettings) as never,
}));

import { SettingsScopeProvider } from "./SettingsScopeContext";
import { VmThreadsSettingsPanel } from "./VmIsolationSettings";

it("asks before letting VMs run contained, and shows how to isolate them", async () => {
  state.updateSettings.mockReset();
  state.updateSettings.mockResolvedValue(AsyncResult.success(config.settings));
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <VmThreadsSettingsPanel />
    </SettingsScopeProvider>,
  );

  await expect
    .element(screen.getByText("VMs can't start on this server.", { exact: false }))
    .toBeVisible();
  await expect.element(screen.getByText(FIX_COMMAND, { exact: false })).toBeVisible();
  const toggle = screen.getByRole("switch", { name: "Require isolation for VMs" });
  await expect.element(toggle).toBeChecked();

  await userEvent.click(toggle);
  await screen.getByRole("button", { name: "Cancel" }).click();
  await expect.element(screen.getByRole("alertdialog")).not.toBeInTheDocument();
  expect(state.updateSettings).not.toHaveBeenCalled();

  await userEvent.click(toggle);
  await screen.getByRole("button", { name: "Allow contained VMs" }).click();
  await vi.waitFor(() =>
    expect(state.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId,
        input: { patch: { vm: { vmRequireIsolation: false } } },
      }),
    ),
  );
});
