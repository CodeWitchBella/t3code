/**
 * `f10-vm-launch`, which starts a rootless VM's Firecracker at the `isolated` or `contained` level,
 * and the choice of a VM's isolation level. The launcher is fixed-purpose: it runs only the pinned
 * bwrap and Firecracker, and builds their arguments itself. Its `probe` says what the host allows.
 */
import type { VmIsolation, VmIsolationLevel } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { PINNED_FILES } from "./guestImage.ts";

export const LAUNCHER = "f10-vm-launch";

/** Root's folder for F10 Code's VM files, which `vm install-launcher` writes. */
export const SYSTEM_VM_DIRECTORY = "/usr/libexec/f10-vm";

/** Where a root install (Ubuntu's) puts it, under an AppArmor profile granting user namespaces. */
export const SYSTEM_LAUNCHER = `${SYSTEM_VM_DIRECTORY}/${LAUNCHER}`;

/** Where the root-installed launcher would be and who owns it; tests point it elsewhere. */
export const VmLauncherHost = Context.Reference<{
  readonly systemLauncher: string;
  readonly systemOwner: number;
  /** The user's isolated slot map; unset, {@link isolatedSlotMapDirectory}. */
  readonly slotMap?: string | undefined;
}>("@t3tools/vm-firecracker/launcher/VmLauncherHost", {
  defaultValue: () => ({ systemLauncher: SYSTEM_LAUNCHER, systemOwner: 0 }),
});

/**
 * The isolated slot map: the user's, not a T3 home's, as the subordinate ids its slots name are.
 * Every T3 home of the user (a `vm:prove` home beside the app's) takes its slots from it.
 */
export const isolatedSlotMapDirectory = (
  environment: Readonly<Record<string, string | undefined>>,
  home: string,
  path: Path.Path,
) => {
  const state = environment.XDG_STATE_HOME;
  const base =
    state !== undefined && path.isAbsolute(state) ? state : path.join(home, ".local", "state");
  return path.join(base, "f10-vm", "isolated-slots");
};

const SubidRange = Schema.Struct({ start: Schema.Int, count: Schema.Int });
export type SubidRange = typeof SubidRange.Type;

/**
 * What `f10-vm-launch probe` prints. `landlockAbi` is 0 without Landlock. `userns`: the launcher
 * gets a user namespace with capabilities. `newuidmap`: newuidmap and newgidmap are root's and
 * privileged. `kvm`: a uid with no groups can open /dev/kvm. `containedSandbox`: `contained` can
 * run: systemd can sandbox a user unit, and Landlock is at {@link CONTAINED_LANDLOCK_ABI}.
 */
export const LauncherProbe = Schema.Struct({
  landlockAbi: Schema.Int,
  userns: Schema.Boolean,
  newuidmap: Schema.Boolean,
  subuid: Schema.NullOr(SubidRange),
  subgid: Schema.NullOr(SubidRange),
  kvm: Schema.Boolean,
  containedSandbox: Schema.Boolean,
  version: Schema.String,
});
export type LauncherProbe = typeof LauncherProbe.Type;
const decodeProbe = Schema.decodeUnknownEffect(Schema.fromJsonString(LauncherProbe));

const PROBE_TIMEOUT = "5 seconds";

/**
 * A contained VM runs as the user: only Landlock's `RESOLVE_UNIX` (ABI 9, Linux 7.1) keeps it from
 * connecting to the user's bus and docker.sock, and its signal scope (ABI 6) from signalling the
 * user's processes. The launcher refuses `contained` below it.
 */
export const CONTAINED_LANDLOCK_ABI = 9;

/**
 * Isolated VMs take host ids from the top of the user's subordinate range, at most one per id in
 * its top half. Rootless Podman maps the whole range by default, so a container uid can be a VM's
 * (65534, `nobody`, is slot 2's with 65536 ids); it shares no path or PID namespace with the VM.
 * useradd gives 65536; less is refused rather than leaving too few slots.
 */
export const MIN_SUBID_COUNT = 65_536;

/** How many slots an isolated VM's ids allow: half the smaller range. */
export const isolatedSlotCapacity = (subuid: SubidRange, subgid: SubidRange) =>
  Math.floor(Math.min(subuid.count, subgid.count) / 2);

/** The host uid and gid slot `slot`'s VM runs as; the launcher maps the same. */
export const isolatedVmIds = (subuid: SubidRange, subgid: SubidRange, slot: number) => ({
  uid: subuid.start + subuid.count - 1 - slot,
  gid: subgid.start + subgid.count - 1 - slot,
});

/** The launcher's arguments for each level, as its CLI contract fixes them. */
export const launcherArguments = (
  input:
    | {
        readonly level: "isolated";
        readonly slot: number;
        readonly slotDirectory: string;
        readonly firecracker: string;
        readonly bwrap: string;
        readonly writableSetup: boolean;
      }
    | {
        readonly level: "contained";
        readonly slotDirectory: string;
        readonly firecracker: string;
        readonly writableSetup: boolean;
      },
): ReadonlyArray<string> => [
  ...(input.level === "isolated"
    ? ["isolated", "--slot", String(input.slot), "--slot-dir", input.slotDirectory]
    : ["contained", "--slot-dir", input.slotDirectory]),
  "--firecracker",
  input.firecracker,
  ...(input.level === "isolated" ? ["--bwrap", input.bwrap] : []),
  // A setup build writes its image, `setup.img`.
  ...(input.writableSetup ? ["--writable-setup"] : []),
];

/** Why the launcher exited before Firecracker ran (its exit codes 64 to 72), as `main.rs` lists them. */
export const launcherExitReason = (code: number): string | undefined => {
  switch (code) {
    case 64:
      return `${LAUNCHER} refused its arguments.`;
    case 65:
      return "The server's user has no /etc/subuid or /etc/subgid line, or too few ids in it for the VM's slot.";
    case 66:
      return "The VM's folder is missing, not the server's user's, or reached through a symlink.";
    case 67:
      return `Firecracker or bwrap isn't the build ${LAUNCHER} pins.`;
    case 68:
      return "Landlock is unavailable, or didn't apply.";
    case 69:
      return "The launcher couldn't get its user namespace or map the VM's ids: newuidmap or newgidmap is missing or refused, or AppArmor restricts user namespaces.";
    case 70:
      return `Contained VMs need a systemd user service whose sandbox applies and Landlock ABI ${CONTAINED_LANDLOCK_ABI} (Linux 7.1) or later, which this host doesn't have.`;
    case 71:
      return `A system call ${LAUNCHER} needs failed.`;
    case 72:
      return `${LAUNCHER} is setuid or setgid, and refuses to run so.`;
    default:
      return undefined;
  }
};

/**
 * The launcher and bwrap a start uses: the root-installed launcher when it is root's and the
 * pinned build, else the image folder's (`launcher` undefined while it has none). The launcher
 * checks bwrap and Firecracker against its own pins.
 */
export const findLauncher = Effect.fn("VmLauncher.find")(function* (imageDirectory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* VmLauncherHost;
  const own = path.join(imageDirectory, LAUNCHER);
  const system = yield* Effect.gen(function* () {
    const info = yield* fs.stat(host.systemLauncher);
    const rootOnly =
      info.type === "File" &&
      Option.getOrUndefined(info.uid) === host.systemOwner &&
      (info.mode & 0o022) === 0;
    if (!rootOnly) return false;
    const digest = yield* Digest.Digest;
    const sha256 = yield* digest.digestHex(Digest.sha256, yield* fs.readFile(host.systemLauncher));
    return sha256 === PINNED_FILES[LAUNCHER].sha256;
  }).pipe(
    Effect.provide(Digest.layerWebCrypto),
    Effect.orElseSucceed(() => false),
  );
  const ownExists = yield* fs.exists(own).pipe(Effect.orElseSucceed(() => false));
  return {
    launcher: system ? host.systemLauncher : ownExists ? own : undefined,
    searched: own,
    bwrap: path.join(imageDirectory, "bwrap"),
  };
});

/** `launcher probe`'s answer, or why there is none. */
export const probeLauncher = Effect.fn("VmLauncher.probe")(
  function* (launcher: string) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(launcher, ["probe"], {
        env: { PATH: "/usr/bin:/bin" },
        extendEnv: false,
        stdin: "ignore",
      }),
    );
    const [stdout, exitCode] = yield* Effect.all(
      [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
      { concurrency: "unbounded" },
    );
    if (exitCode !== 0) return { error: `\`${launcher} probe\` exited with code ${exitCode}.` };
    return yield* decodeProbe(stdout.trim()).pipe(
      Effect.map((probe): LauncherProbe | { readonly error: string } => probe),
      Effect.orElseSucceed(() => ({ error: `\`${launcher} probe\` printed no valid answer.` })),
    );
  },
  Effect.scoped,
  Effect.timeoutOption(PROBE_TIMEOUT),
  Effect.map((answer) =>
    answer._tag === "Some" ? answer.value : { error: `\`${LAUNCHER} probe\` did not answer.` },
  ),
  Effect.catch((cause) => Effect.succeed({ error: `Could not run ${LAUNCHER}: ${cause.message}` })),
);

/**
 * A free subordinate id range for a `usermod` fix: the first whole 65536 at or above 100000 past
 * every range `/etc/subuid` and `/etc/subgid` already give.
 */
export const freeSubidRange = (files: ReadonlyArray<string>) => {
  let end = 100_000;
  for (const line of files.flatMap((text) => text.split("\n"))) {
    const [, start = "", count = ""] = line.trim().split(":");
    const last = Number(start) + Number(count);
    if (/^[0-9]+$/u.test(start) && /^[0-9]+$/u.test(count) && last > end) end = last;
  }
  const start = Math.ceil(end / MIN_SUBID_COUNT) * MIN_SUBID_COUNT;
  return `${start}-${start + MIN_SUBID_COUNT - 1}`;
};

export interface IsolationChoiceInput {
  /** `vmRequireIsolation`: refuse anything below `isolated`. */
  readonly required: boolean;
  readonly probe: LauncherProbe | { readonly error: string } | undefined;
  /** Where the launcher was looked for, when it wasn't found. */
  readonly launcherSearched: string;
  /** The command that sets up `isolated` where the host needs a root step (Ubuntu's AppArmor). */
  readonly installIsolatedCommand: string | undefined;
  /** What `usermod --add-subuids` would add; see `freeSubidRange`. */
  readonly freeSubids: string;
}

const refuse = (
  reason: NonNullable<VmIsolation["reason"]>,
  detail?: string,
  fixCommand?: string,
): VmIsolation => ({
  reason,
  ...(detail === undefined ? {} : { detail }),
  ...(fixCommand === undefined ? {} : { fixCommand }),
});

/**
 * The strongest level a VM can start at now: `isolated` where user namespaces and a big enough
 * subordinate range allow it, then `contained` only where systemd sandboxes a user unit.
 * `required` refuses `contained`.
 */
export const chooseIsolation = (input: IsolationChoiceInput): VmIsolation => {
  const probe = input.probe;
  if (probe === undefined) {
    return refuse("launcher-missing", `${input.launcherSearched} is missing.`);
  }
  if ("error" in probe) return refuse("launcher-missing", probe.error);
  if (probe.landlockAbi < 1) return refuse("landlock-unavailable");
  const { subuid, subgid } = probe;
  const hostMissing = [
    probe.userns
      ? undefined
      : "The launcher can't have a user namespace with capabilities: AppArmor restricts them, or they're turned off.",
    probe.newuidmap
      ? undefined
      : "/usr/bin/newuidmap and /usr/bin/newgidmap are missing, or not root's setuid helpers (the uidmap package).",
    probe.kvm
      ? undefined
      : "/dev/kvm isn't open to every user, as each isolated VM's own uid needs.",
  ].filter((line) => line !== undefined);
  const whyNotIsolated: VmIsolation =
    hostMissing.length > 0
      ? refuse("userns-unavailable", hostMissing.join(" "), input.installIsolatedCommand)
      : subuid === null ||
          subgid === null ||
          subuid.count < MIN_SUBID_COUNT ||
          subgid.count < MIN_SUBID_COUNT
        ? refuse(
            "subids-missing",
            `/etc/subuid has ${subuid?.count ?? 0} ids and /etc/subgid ${subgid?.count ?? 0} for this user; isolated VMs need ${MIN_SUBID_COUNT} of each.`,
            `sudo usermod --add-subuids ${input.freeSubids} --add-subgids ${input.freeSubids} "$USER"`,
          )
        : { level: "isolated" };
  if (whyNotIsolated.level !== undefined || input.required) return whyNotIsolated;
  if (!probe.containedSandbox || probe.landlockAbi < CONTAINED_LANDLOCK_ABI) {
    const notContained =
      probe.landlockAbi < CONTAINED_LANDLOCK_ABI
        ? `VMs can't run contained either: that needs Landlock ABI ${CONTAINED_LANDLOCK_ABI} (Linux 7.1) or later, to keep them from the user's sockets and processes, and this kernel has ABI ${probe.landlockAbi}.`
        : "systemd can't sandbox a user service here, so VMs can't run contained either.";
    return {
      ...whyNotIsolated,
      detail:
        whyNotIsolated.detail === undefined
          ? notContained
          : `${whyNotIsolated.detail} ${notContained}`,
    };
  }
  return { ...whyNotIsolated, level: "contained" satisfies VmIsolationLevel };
};
