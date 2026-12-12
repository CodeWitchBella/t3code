import { CLI_COMMAND } from "@t3tools/shared/distribution";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  renderInstallLauncherScript,
  renderUninstallLauncherScript,
} from "@t3tools/vm-firecracker/launcher-script";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { Command } from "effect/cli";

import { hostShellWord, resolveHostCliCommand } from "./invocation.ts";

const PIPE = " | sudo sh";

/** How the server's user runs `vm <subcommand>` from a terminal on this host, piped into `sudo sh`. */
const rootSetupCommand = Effect.fnUntraced(function* (subcommand: string) {
  const entry = (yield* HostProcess.Arguments)[1] ?? "";
  // A checkout's server runs from source, and so does its installer: no installed CLI matches it.
  if (!(yield* HostProcess.IsExecutable) && entry.endsWith(".ts")) {
    const node = yield* HostProcess.ExecutablePath;
    return `${hostShellWord("linux", node)} ${hostShellWord("linux", entry)} vm ${subcommand}${PIPE}`;
  }
  const { command } = yield* resolveHostCliCommand(`vm ${subcommand}`);
  return `${command.replace(/^t3 /u, `${CLI_COMMAND} `)}${PIPE}`;
});

/** How the server's user sets up isolated VMs where the host needs root for it (Ubuntu). */
export const installLauncherCommand = rootSetupCommand("install-launcher");

const installLauncher = Command.make("install-launcher").pipe(
  Command.withDescription(
    "Prints a script that sets up isolated VM threads on Ubuntu (the VM launcher, its AppArmor profile, /dev/kvm for every user), to read and pipe into `sudo sh`. Re-run it to update.",
  ),
  Command.withHandler(() => Console.log(renderInstallLauncherScript().trimEnd())),
);

const uninstallLauncher = Command.make("uninstall-launcher").pipe(
  Command.withDescription(
    "Prints the script that removes what `vm install-launcher` set up, to pipe into `sudo sh`.",
  ),
  Command.withHandler(() => Console.log(renderUninstallLauncherScript().trimEnd())),
);

export const vmCommand = Command.make("vm").pipe(
  Command.withDescription("Set up how VM threads run on this host."),
  Command.withSubcommands([installLauncher, uninstallLauncher]),
);
