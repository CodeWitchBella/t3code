import type { VmAvailability } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export interface VmHostFiles {
  readonly rootfs: string;
  readonly kernel: string;
  readonly firecracker: string;
}

export interface VmHostTools {
  readonly mkfsExt4: string;
  readonly git: string;
  readonly mksquashfs: string;
  /** Isolated only: grants each VM's uid its own files. */
  readonly setfacl: string | undefined;
}

export type VmHostProbe =
  | { readonly availability: VmAvailability & { readonly available: false } }
  | {
      readonly availability: VmAvailability & { readonly available: true };
      readonly files: VmHostFiles;
      readonly tools: VmHostTools;
    };

/**
 * Where the VM images are, one folder per image (`currentImageDirectory`): a packaged server
 * downloads its own, and `vp run vm:image` builds the checkout's.
 */
export const vmImagesDirectory = (baseDir: string, path: Path.Path) =>
  path.join(baseDir, "vm", "images");

// e2fsprogs lives in sbin, which Debian leaves off user PATHs.
export const SBIN_DIRECTORIES = ["/usr/sbin", "/sbin"];

/** The executable `name` in the first directory of `searchPath`, then of `extra`, that has one. */
export const findHostTool = Effect.fnUntraced(function* (
  name: string,
  searchPath: string | undefined,
  extra: ReadonlyArray<string> = [],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directories = (searchPath ?? "").split(":").filter(path.isAbsolute);
  for (const directory of [...directories, ...extra]) {
    const candidate = path.join(directory, name);
    const executable = yield* fs.stat(candidate).pipe(
      Effect.map((info) => info.type === "File" && (info.mode & 0o111) !== 0),
      Effect.orElseSucceed(() => false),
    );
    if (executable) return candidate;
  }
  return undefined;
});

const unavailable = (
  reason: NonNullable<VmAvailability["reason"]>,
  detail?: string,
): VmHostProbe => ({
  availability: { available: false, reason, ...(detail === undefined ? {} : { detail }) },
});

/** Checks what a VM needs on this host, in the order a user would fix it. */
export const probeHost = Effect.fn("VmRuntime.probeHost")(function* (input: {
  /** The server's own image folder. */
  readonly imageDirectory: string;
  readonly kvmDevice: string;
  readonly searchPath: string | undefined;
  /** Why the server has no guest agent to give a VM, as `guestAgentDrive.missingGuestAgent`. */
  readonly missingGuestAgent: Effect.Effect<{ readonly detail?: string } | undefined>;
  /** The image's missing files are built before a VM boots, so they don't make VMs unavailable. */
  readonly buildsMissingImage: boolean;
  /** The user manager's socket VMs run under, undefined when it can't be named. */
  readonly userManagerSocket: string | undefined;
  /** VMs run isolated, as their slots' own uids, which needs `setfacl` too. */
  readonly isolated: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  // The guest kernel, Firecracker and the image build are pinned for x86_64 Linux only.
  if (platform !== "linux" || architecture !== "x64") return unavailable("unsupported-platform");
  // VMs start as host systemd units, which would get this sandbox's paths. The Flatpak runs its
  // server on the host, so this one lost the app's host access (org.freedesktop.Flatpak).
  if (yield* fs.exists("/.flatpak-info").pipe(Effect.orElseSucceed(() => false))) {
    return unavailable("flatpak-sandbox");
  }
  const missingAgent = yield* input.missingGuestAgent;
  if (missingAgent !== undefined) return unavailable("guest-agent-missing", missingAgent.detail);

  const accessible = (file: string, writable: boolean) =>
    fs.access(file, { readable: true, writable }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  const isFile = (file: string, executable: boolean) =>
    fs.stat(file).pipe(
      Effect.map((info) => info.type === "File" && (!executable || (info.mode & 0o111) !== 0)),
      Effect.orElseSucceed(() => false),
    );
  const usable = (file: string, executable: boolean) =>
    path.isAbsolute(file)
      ? Effect.zipWith(accessible(file, false), isFile(file, executable), (a, b) => a && b)
      : Effect.succeed(false);

  if (!(yield* accessible(input.kvmDevice, true))) {
    return unavailable("kvm-unavailable", input.kvmDevice);
  }
  // Without lingering, a headless server's user manager exists only while the user is logged in.
  const userManager = input.userManagerSocket;
  if (
    userManager === undefined ||
    !(yield* fs.exists(userManager).pipe(Effect.orElseSucceed(() => false)))
  ) {
    return unavailable("systemd-user-manager-missing", userManager);
  }

  const images = input.imageDirectory;
  const files: VmHostFiles = {
    rootfs: path.join(images, "rootfs.ext4"),
    kernel: path.join(images, "vmlinux"),
    firecracker: path.join(images, "firecracker"),
  };
  if (!input.buildsMissingImage) {
    if (!(yield* usable(files.rootfs, false))) return unavailable("rootfs-missing", files.rootfs);
    if (!(yield* usable(files.kernel, false))) return unavailable("kernel-missing", files.kernel);
    if (!(yield* usable(files.firecracker, true))) {
      return unavailable("firecracker-missing", files.firecracker);
    }
  }

  const findTool = (name: string, extra: ReadonlyArray<string>) =>
    findHostTool(name, input.searchPath, extra);
  const mkfsExt4 = yield* findTool("mkfs.ext4", SBIN_DIRECTORIES);
  if (mkfsExt4 === undefined) return unavailable("host-tool-missing", "mkfs.ext4");
  const git = yield* findTool("git", []);
  if (git === undefined) return unavailable("host-tool-missing", "git");
  const mksquashfs = yield* findTool("mksquashfs", []);
  if (mksquashfs === undefined) return unavailable("host-tool-missing", "mksquashfs");
  const setfacl = input.isolated ? yield* findTool("setfacl", []) : undefined;
  if (input.isolated && setfacl === undefined) return unavailable("host-tool-missing", "setfacl");

  return {
    availability: { available: true },
    files,
    tools: { mkfsExt4, git, mksquashfs, setfacl },
  } satisfies VmHostProbe;
});
