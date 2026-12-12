// @effect-diagnostics nodeBuiltinImport:off - the uninstall script bakes in this account's passwd entry, which it checks against `id`.
import * as NodeOS from "node:os";

import { CLI_COMMAND } from "@t3tools/shared/distribution";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  jailerScriptUser,
  renderUninstallJailerScript,
} from "@t3tools/vm-firecracker/legacy-jailer-script";
import {
  renderInstallLauncherScript,
  renderUninstallLauncherScript,
} from "@t3tools/vm-firecracker/launcher-script";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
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

class VmJailerScriptError extends Schema.TaggedError<VmJailerScriptError>()("VmJailerScriptError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const scriptUser = Effect.gen(function* () {
  const info = yield* Effect.try({
    try: () => NodeOS.userInfo(),
    catch: () => new VmJailerScriptError({ detail: "Could not read this account's user entry." }),
  });
  const user = jailerScriptUser({ name: info.username, uid: info.uid, gid: info.gid });
  if (user === undefined) {
    return yield* new VmJailerScriptError({
      detail:
        info.uid === 0
          ? "Run this as the user whose jailer setup it removes, without sudo, and pipe what it prints into sudo sh."
          : `The account ${info.username} (uid ${info.uid}, group ${info.gid}) never had a jailer setup: its name has characters the setup refused, or its group is root's.`,
    });
  }
  return user;
});

const uninstallJailer = Command.make("uninstall-jailer").pipe(
  Command.withDescription(
    "Prints a script that removes the Firecracker jailer setup older F10 Code installed, to read and pipe into `sudo sh -s -- --yes` (or `--keep-data`). Start each VM thread once first (send a message or open a terminal): that copies its disk out.",
  ),
  Command.withHandler(() =>
    scriptUser.pipe(
      Effect.flatMap((user) => Console.log(renderUninstallJailerScript(user).trimEnd())),
    ),
  ),
);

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
  Command.withSubcommands([uninstallJailer, installLauncher, uninstallLauncher]),
);
