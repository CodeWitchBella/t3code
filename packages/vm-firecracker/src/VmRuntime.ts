/**
 * One VM per VM-isolated thread. Callers get a handle from `ensure` and run guest
 * commands through it; how the host reaches the guest (the guest agent over vsock) stays
 * behind this interface.
 */
import {
  type ThreadId,
  type VmAvailability,
  type VmSettings,
  type VmState,
  VmUnavailableReason,
} from "@t3tools/contracts";
import type * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Sink from "effect/Sink";
import type * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

const encoder = new TextEncoder();

/**
 * The image's layout (`packages/vm-firecracker/image`): the repository lives here, an overlay of the thread's
 * data disk over its read-only project layer.
 */
export const VM_GUEST_WORKSPACE = "/workspace";
/** The guest user `agent`'s home, also on the data disk. */
export const VM_GUEST_HOME = "/home/agent";
/** The user config drive's mount, whose `plugins/` the guest's Claude loads plugins from. */
export const VM_GUEST_USER_CONFIG = "/opt/claude-user";
export const VM_GUEST_USER_PLUGINS = `${VM_GUEST_USER_CONFIG}/plugins`;
/** What the guest holds in place of a credential; the host's proxy swaps in the real one. */
export const VM_GUEST_CREDENTIAL_PLACEHOLDER = "t3-vm-placeholder";
/**
 * The guest's only way out for clients that read proxy variables: its forwarder to the host's
 * proxy. Give it to every guest shell and agent; it names no credential.
 */
export const VM_GUEST_PROXY_ENV = {
  HTTP_PROXY: "http://127.0.0.1:3128",
  HTTPS_PROXY: "http://127.0.0.1:3128",
  NO_PROXY: "localhost,127.0.0.1,::1",
  // curl and wget read only these for http:// URLs, and would otherwise fail on DNS unseen.
  http_proxy: "http://127.0.0.1:3128",
  https_proxy: "http://127.0.0.1:3128",
  no_proxy: "localhost,127.0.0.1,::1",
  // Node's built-in fetch and http modules ignore the variables above without it.
  NODE_USE_ENV_PROXY: "1",
  // The system bundle, which holds the proxy's CA (`t3-ca-setup`), for clients that ship their
  // own roots (Node, Python's requests, uv) and would refuse intercepted hosts.
  NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt",
  REQUESTS_CA_BUNDLE: "/etc/ssl/certs/ca-certificates.crt",
  SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
} as const;

// Stable and short: socket paths must fit in 107 bytes, and dev servers share a T3 home.
export function shortHash(text: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of encoder.encode(text)) {
    hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * The per-thread directory name under `<baseDir>/vm/threads` and `<baseDir>/vm/mirrors`. Thread
 * ids are client-chosen strings; anything but a plain name gets a hashed directory.
 */
export function threadDirectoryName(threadId: ThreadId): string {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(threadId)
    ? threadId
    : `id-${shortHash(threadId)}`;
}

/**
 * The host copy of a thread's guest `~/.claude` under the T3 home (`vm/mirrors`). It outlives
 * Delete VM and goes with the thread.
 */
export const vmMirrorDirectory = (
  path: { readonly join: (...segments: ReadonlyArray<string>) => string },
  baseDir: string,
  threadId: ThreadId,
): string => path.join(baseDir, "vm", "mirrors", threadDirectoryName(threadId));

export interface VmCommand {
  /** Runs as the guest user `agent`. */
  readonly command: ReadonlyArray<string>;
  /**
   * Added to the guest's base environment (HOME, USER, LOGNAME, SHELL, PATH, LANG).
   * Nothing is inherited from the host.
   */
  readonly env?: Readonly<Record<string, string>>;
  /** A guest directory; defaults to `/workspace`. */
  readonly cwd?: string;
}

export type VmSignal = "SIGTERM" | "SIGKILL" | "SIGINT" | "SIGHUP";

/** A guest process with stdio pipes. Closing its scope ends the guest process's whole session. */
export interface VmProcess {
  readonly stdin: Sink.Sink<void, Uint8Array, never, VmCommandError>;
  readonly stdout: Stream.Stream<Uint8Array, VmCommandError>;
  /** Kept in a small buffer that drops the oldest output when nothing reads it. */
  readonly stderr: Stream.Stream<Uint8Array, VmCommandError>;
  /** The guest command's exit code; 255 when the connection failed or a signal ended it. */
  readonly exitCode: Effect.Effect<number, VmCommandError>;
  /** Signals every process in the guest command's session. */
  readonly kill: (signal?: VmSignal) => Effect.Effect<void, VmCommandError>;
}

/**
 * A guest process that outlives its VM's hibernations: the runtime reattaches it after each
 * restore. It ends with exit code 255 when its VM stops or boots without restoring.
 */
export interface VmPersistentProcess extends VmProcess {
  /**
   * Starts or restores its VM and holds it running until `idle`. False when the process ended,
   * or was lost because its VM stopped or booted without restoring.
   */
  readonly wake: Effect.Effect<boolean, VmCommandError>;
  /**
   * Its owner is idle: the process stops holding the VM running, and the VM hibernates now
   * unless something else holds it. A write restores the VM without holding it.
   */
  readonly idle: Effect.Effect<void>;
}

export interface VmExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface VmHandle {
  readonly threadId: ThreadId;
  /**
   * This `ensure` created the data disk: `/home/agent` starts empty, and `/workspace` shows the
   * project layer's detached checkout until the thread's branch is checked out.
   */
  readonly createdDisk: boolean;
  readonly spawn: (input: VmCommand) => Effect.Effect<VmProcess, VmError, Scope.Scope>;
  /** Holds the VM running from its start until its `idle`; it survives hibernations. */
  readonly spawnPersistent: (
    input: VmCommand,
  ) => Effect.Effect<VmPersistentProcess, VmError, Scope.Scope>;
  /** Output beyond 4 MiB per stream is dropped. */
  readonly exec: (
    input: VmCommand & { readonly stdin?: Uint8Array | string },
  ) => Effect.Effect<VmExecResult, VmError>;
  /** A login shell on a guest PTY; killing the returned process ends it. */
  readonly openPty: (input: {
    readonly cols: number;
    readonly rows: number;
    readonly env?: Readonly<Record<string, string>>;
    readonly cwd?: string;
  }) => Effect.Effect<PtyAdapter.PtyProcess, VmError>;
  /** Writes a file in the guest, replacing it, and creates its parent directories. */
  readonly copyIn: (
    input: { readonly guestPath: string } & (
      | { readonly data: Uint8Array }
      | { readonly hostPath: string }
    ),
  ) => Effect.Effect<void, VmError>;
  /**
   * Copies a host directory's files into a guest directory, creating it; existing guest files
   * with the same names are replaced. Host symlinks are copied as links, never followed.
   */
  readonly copyInDirectory: (input: {
    readonly hostPath: string;
    readonly guestPath: string;
  }) => Effect.Effect<void, VmError>;
  /**
   * Replaces `hostPath` with the guest directory's regular files and folders. Guest
   * symlinks, links and special files are skipped; names leaving the target fail it.
   * `None` when the guest directory doesn't exist; `hostPath` is then left as it was.
   */
  readonly pull: (input: {
    readonly guestPath: string;
    readonly hostPath: string;
  }) => Effect.Effect<Option.Option<{ readonly files: number; readonly bytes: number }>, VmError>;
}

export class VmUnavailableError extends Schema.TaggedError<VmUnavailableError>()(
  "VmUnavailableError",
  {
    reason: VmUnavailableReason,
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return `VM isolation is not available on this server (${this.reason}).`;
  }
}

/** Another T3 server sharing this T3 home runs the thread's VM; this one never boots its disk. */
export class VmInUseError extends Schema.TaggedError<VmInUseError>()("VmInUseError", {
  threadId: Schema.String,
}) {
  override get message(): string {
    return `The VM for thread ${this.threadId} is running under another T3 server.`;
  }
}

export class VmBootError extends Schema.TaggedError<VmBootError>()("VmBootError", {
  threadId: Schema.String,
  /** Diagnostics only: which boot step failed. */
  stage: Schema.Literals(["disk", "start", "connect"]),
  cause: Schema.optional(Schema.Defect()),
  /** Replaces the message when the cause says more than serial.log would. */
  detail: Schema.optional(Schema.String),
}) {
  override get message(): string {
    return (
      this.detail ??
      `The VM for thread ${this.threadId} failed to boot (${this.stage}). Its serial.log has details.`
    );
  }
}

export class VmNotRunningError extends Schema.TaggedError<VmNotRunningError>()(
  "VmNotRunningError",
  { threadId: Schema.String },
) {
  override get message(): string {
    return `The VM for thread ${this.threadId} is no longer running.`;
  }
}

export class VmCommandError extends Schema.TaggedError<VmCommandError>()("VmCommandError", {
  threadId: Schema.String,
  operation: Schema.Literals(["spawn", "exec", "openPty", "copyIn", "pull", "kill"]),
  exitCode: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const exit = this.exitCode === undefined ? "" : ` (exit code ${this.exitCode})`;
    return `A ${this.operation} in the VM for thread ${this.threadId} failed${exit}.`;
  }
}

export class VmPullError extends Schema.TaggedError<VmPullError>()("VmPullError", {
  threadId: Schema.String,
  reason: Schema.Literals(["unsafe-path", "too-large", "invalid-archive"]),
}) {
  override get message(): string {
    return `Copying files out of the VM for thread ${this.threadId} failed (${this.reason}).`;
  }
}

export class VmDeleteError extends Schema.TaggedError<VmDeleteError>()("VmDeleteError", {
  threadId: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `The VM for thread ${this.threadId} could not be deleted.`;
  }
}

export type VmError =
  | VmUnavailableError
  | VmBootError
  | VmInUseError
  | VmNotRunningError
  | VmCommandError
  | VmPullError;

/** What the server tells the runtime: where VM state lives and the current VM settings. */
export class VmRuntimeConfig extends Context.Service<
  VmRuntimeConfig,
  {
    /** The T3 home: images are in `<baseDir>/vm/images`, thread VMs live in `<baseDir>/vm/threads`. */
    readonly baseDir: string;
    /** Identifies the owning server in pid records, since dev servers can share a T3 home. */
    readonly stateDir: string;
    readonly settings: Effect.Effect<VmSettings>;
    /** How long the server stop waits for VMs to hibernate (15 seconds by default). */
    readonly shutdownLimit?: Duration.Duration;
    /** The terminal command that sets up isolated VMs where the host needs root for it (`… vm install-launcher | sudo sh`). */
    readonly installIsolatedCommand?: string;
  }
>()("@t3tools/vm-firecracker/VmRuntime/VmRuntimeConfig") {}

/**
 * Receives guest-initiated connections on the proxy vsock port (the guest's forwarders
 * on 127.0.0.1:3128 and :80). Without one, the runtime does not listen and the guest's
 * connections are refused.
 */
export const VmProxyHandler = Context.Reference<
  ((connection: VmProxyConnection) => Effect.Effect<void>) | undefined
>("t3/vm/VmProxyHandler", { defaultValue: () => undefined });

export interface VmProxyConnection {
  readonly threadId: ThreadId;
  readonly socket: Socket.Socket;
  /** Whether the connection keeps an idle VM from hibernating; it does until told otherwise. */
  readonly holdsVm: (holds: boolean) => void;
  /**
   * From the VM that makes a project's setup image for `threadId`'s start: it gets the
   * thread's allowlist and credentials, and no route but the CA's.
   */
  readonly setup?: true;
}

/** What the git route serves a thread: the repository's git directory and the thread's branch. */
export interface VmThreadRepository {
  readonly gitDirectory: string;
  readonly branch: string;
  /** The thread's project's VM setup; absent without a project. */
  readonly setup?: VmProjectSetup;
}

/** What a project's setup image is made from. Nothing of it comes from the thread's branch. */
export interface VmProjectSetup {
  /** Keys its images, so projects on one repository never share one. */
  readonly projectId: string;
  /**
   * The commit checked out in the project folder: the only source of the committed script and of
   * the setup's `/workspace`, undefined when the folder has none. Read only when a setup is linked.
   */
  readonly commit: Effect.Effect<string | undefined>;
  /** The project settings' setup, run after the committed one. */
  readonly script?: string;
}

/**
 * The repository a thread's new data disk is layered over. Without one (the default) the runtime
 * creates no disk.
 */
export const VmRepositorySource = Context.Reference<
  (threadId: ThreadId) => Effect.Effect<VmThreadRepository | undefined>
>("t3/vm/VmRepositorySource", { defaultValue: () => () => Effect.undefined });

/**
 * The Claude drive a thread's VM boots with: a read-only squashfs holding `claude`, mounted at
 * /opt/claude. Without one (the default) the VM has no Claude. A failure's message is the boot's.
 */
export const VmClaudeSource = Context.Reference<
  (threadId: ThreadId) => Effect.Effect<string | undefined, { readonly message: string }>
>("t3/vm/VmClaudeSource", { defaultValue: () => () => Effect.undefined });

/**
 * The user config drive a thread's VM boots with, after Claude's: the user's `CLAUDE.md`, skills
 * and plugins (`claudeUserConfig.ts`). Only a VM with Claude gets one. Without one (the default,
 * or the setting off) the guest sees none of the user's config.
 */
export const VmUserConfigSource = Context.Reference<
  (threadId: ThreadId) => Effect.Effect<string | undefined>
>("t3/vm/VmUserConfigSource", { defaultValue: () => () => Effect.undefined });

/**
 * What a VM start waits for before it boots: undefined while the image is current, otherwise the
 * image's build. Fails, as the build can, when the image can't be made current. Without
 * `buildsMissing`, a missing image file makes VM threads unavailable instead.
 */
export const VmImageGate = Context.Reference<{
  readonly buildsMissing: boolean;
  readonly wait: Effect.Effect<
    Effect.Effect<void, { readonly message: string }> | undefined,
    { readonly message: string }
  >;
}>("t3/vm/VmImageGate", {
  defaultValue: () => ({ buildsMissing: false, wait: Effect.undefined }),
});

const notProvided = new VmUnavailableError({ reason: "unsupported-platform" });

export class VmRuntime extends Context.Reference<{
  /** Checked on each read: KVM, the image files and host tools can change at any time. */
  readonly availability: Effect.Effect<VmAvailability>;
  /**
   * Boots the thread's VM, or reuses it, creating its data disk on first use over its project's
   * layer (from `VmRepositorySource`).
   */
  readonly ensure: (threadId: ThreadId) => Effect.Effect<VmHandle, VmError>;
  /** Shuts the VM down, and drops what a hibernated one kept in memory; its disk stays. */
  readonly stop: (threadId: ThreadId) => Effect.Effect<void>;
  /**
   * Stops the VM and removes its disk, keys and layer link. The next `ensure` starts from scratch.
   * `state` then reads `deleted` if it had a disk, unless `forget` (the thread goes too).
   */
  readonly delete: (
    threadId: ThreadId,
    options?: { readonly forget?: true },
  ) => Effect.Effect<void, VmDeleteError>;
  /** The current state, then every change. */
  readonly state: (threadId: ThreadId) => Stream.Stream<VmState>;
}>("t3/vm/VmRuntime", {
  // Fails closed: a server or test harness without the real runtime runs no VM.
  defaultValue: () => ({
    availability: Effect.succeed({ available: false, reason: "unsupported-platform" }),
    ensure: () => Effect.fail(notProvided),
    stop: () => Effect.void,
    delete: () => Effect.void,
    state: () => Stream.make({ status: "absent" }),
  }),
}) {}
