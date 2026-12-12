import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ThreadId, TrimmedString } from "./baseSchemas.ts";

const VmVcpuCount = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 }));
const VmMemoryMib = Schema.Int.check(Schema.isBetween({ minimum: 512, maximum: 1_048_576 }));
const VmDiskGib = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16_384 }));
const VmIdleTimeoutMinutes = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_080 }));

/** Firecracker VMs for VM-isolated threads. The image is always the server's own, in `<T3 home>/vm/images`. */
export const VmSettings = Schema.Struct({
  vcpuCount: VmVcpuCount.pipe(Schema.withDecodingDefault(Effect.succeed(4))),
  memoryMib: VmMemoryMib.pipe(Schema.withDecodingDefault(Effect.succeed(4096))),
  /** Applies when a thread's data disk is created; existing disks keep their size. */
  diskGib: VmDiskGib.pipe(Schema.withDecodingDefault(Effect.succeed(20))),
  /** A VM with no agent, terminal or command running stops after this long. */
  idleTimeoutMinutes: VmIdleTimeoutMinutes.pipe(Schema.withDecodingDefault(Effect.succeed(2))),
  /** Every worktree launch on this server starts a VM thread, whichever client or agent asked. */
  worktreeMeansVm: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * No agent on this server runs outside a VM: host launches are refused and host threads take no
   * turns. Implies `worktreeMeansVm`.
   */
  vmThreadsOnly: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * VMs never start below the `isolated` level. Unset until the server first sees VMs can run
   * isolated, which turns it on; turning it off needs a confirmation.
   */
  vmRequireIsolation: Schema.optionalKey(Schema.Boolean),
  /**
   * VM threads' Claude sees the user's `CLAUDE.md`, skills and enabled plugins from its instance's
   * config folder, read-only. Never `settings.json`, which holds hooks, permissions and env values.
   */
  syncUserConfig: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type VmSettings = typeof VmSettings.Type;

export const VmSettingsPatch = Schema.Struct({
  vcpuCount: Schema.optionalKey(VmVcpuCount),
  memoryMib: Schema.optionalKey(VmMemoryMib),
  diskGib: Schema.optionalKey(VmDiskGib),
  idleTimeoutMinutes: Schema.optionalKey(VmIdleTimeoutMinutes),
  worktreeMeansVm: Schema.optionalKey(Schema.Boolean),
  vmThreadsOnly: Schema.optionalKey(Schema.Boolean),
  vmRequireIsolation: Schema.optionalKey(Schema.Boolean),
  syncUserConfig: Schema.optionalKey(Schema.Boolean),
});

export const VM_HOST_NAME_MAX_LENGTH = 253;
export const VM_NETWORK_ALLOWLIST_MAX_ENTRIES = 200;

/** How the proxy and clients compare host names and allowlist entries. */
export function normalizeVmHostName(name: string): string {
  return name.trim().toLowerCase().replace(/\.$/u, "");
}

/** T3 Code's own guest routes, which no allowlist entry may name. */
export function isVmInternalHostName(name: string): boolean {
  return name === "t3.internal" || name.endsWith(".t3.internal");
}

// A host name, or `*.` and one for the names below it. No IP literals, ports or single labels.
const VM_NETWORK_HOST_PATTERN =
  /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu;
const VmNetworkAllowlistEntry = Schema.String.check(
  Schema.isMaxLength(VM_HOST_NAME_MAX_LENGTH),
  Schema.isPattern(VM_NETWORK_HOST_PATTERN),
);

/** Hosts a VM thread's guest may reach with `CONNECT host:443`; everything else is blocked. */
export const VmNetworkAllowlist = Schema.Array(VmNetworkAllowlistEntry).check(
  Schema.isMaxLength(VM_NETWORK_ALLOWLIST_MAX_ENTRIES),
);

export const VM_SETUP_SCRIPT_MAX_LENGTH = 65_536;

/**
 * Shell commands run as root over the VM image when a project's setup image is made, after the
 * repository's own `.f10/vm-setup.sh`; empty runs nothing. Never in t3.json: the guest can edit
 * and push repository files.
 */
export const VmSetupScript = TrimmedString.check(Schema.isMaxLength(VM_SETUP_SCRIPT_MAX_LENGTH));

const VM_NETWORK_CREDENTIALS_MAX_ENTRIES = 100;

/**
 * How the proxy sends a credential: `basic` is a user name and password (a PyPI token is the
 * password for the user name `__token__`), `bearer` a token, `header` a header of its own name.
 */
export const VmNetworkCredentialScheme = Schema.Literals(["basic", "bearer", "header"]);
export type VmNetworkCredentialScheme = typeof VmNetworkCredentialScheme.Type;

const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
// The proxy sets or drops these itself.
const RESERVED_HEADER_NAMES = new Set([
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export type VmNetworkCredentialProblem =
  | "control-character"
  | "colon-in-user"
  | "unexpected-name"
  | "invalid-header-name"
  | "reserved-header-name";

/** Why a credential can't be sent, or null when it can. */
export function vmNetworkCredentialProblem(credential: {
  readonly scheme: VmNetworkCredentialScheme;
  readonly name?: string | undefined;
  readonly value: string;
}): VmNetworkCredentialProblem | null {
  const name = credential.name ?? "";
  if (/[\0-\x1f\x7f]/u.test(credential.value) || /[\0-\x1f\x7f]/u.test(name)) {
    return "control-character";
  }
  if (credential.scheme === "basic" && name.includes(":")) return "colon-in-user";
  if (credential.scheme === "bearer" && name !== "") return "unexpected-name";
  if (credential.scheme === "header") {
    if (!HTTP_TOKEN.test(name)) return "invalid-header-name";
    if (RESERVED_HEADER_NAMES.has(name.toLowerCase())) return "reserved-header-name";
  }
  return null;
}

/**
 * A credential T3 Code's proxy adds to a host's requests from VM threads. The guest never holds
 * it: the proxy intercepts the host's HTTPS with a CA the guest trusts and adds the header.
 */
export const VmNetworkCredential = Schema.Struct({
  scheme: VmNetworkCredentialScheme,
  /** `basic`: the user name. `header`: the header's name. */
  name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  /**
   * The password, token or header value. It lives in the secret store; clients see it empty with
   * `valueRedacted`, and sending that back keeps it.
   */
  value: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  valueRedacted: Schema.optionalKey(Schema.Boolean),
}).check(
  Schema.makeFilter((credential) => {
    const problem = vmNetworkCredentialProblem(credential);
    return problem === null || `This credential can't be sent (${problem}).`;
  }),
);
export type VmNetworkCredential = typeof VmNetworkCredential.Type;

/**
 * By allowlist entry: the host, or `*.example.com` for the names below it. Keys are checked here,
 * not by the record's key schema, which would drop a bad one silently.
 */
export const VmNetworkCredentials = Schema.Record(Schema.String, VmNetworkCredential).check(
  Schema.makeFilter((credentials) => {
    const hosts = Object.keys(credentials);
    if (hosts.length > VM_NETWORK_CREDENTIALS_MAX_ENTRIES) {
      return `At most ${VM_NETWORK_CREDENTIALS_MAX_ENTRIES} credentials.`;
    }
    const invalid = hosts.find(
      (host) => host.length > VM_HOST_NAME_MAX_LENGTH || !VM_NETWORK_HOST_PATTERN.test(host),
    );
    return invalid === undefined || `${invalid} is not a host name or *.domain.`;
  }),
);
export type VmNetworkCredentials = typeof VmNetworkCredentials.Type;

export const VmUnavailableReason = Schema.Literals([
  "unsupported-platform",
  "flatpak-sandbox",
  "guest-agent-missing",
  "kvm-unavailable",
  "systemd-user-manager-missing",
  "rootfs-missing",
  "kernel-missing",
  "firecracker-missing",
  "host-tool-missing",
]);
export type VmUnavailableReason = typeof VmUnavailableReason.Type;

/**
 * Every T3 MCP tool a VM thread may list or call. Each acts on the calling thread alone and
 * reaches nothing on the host; every other tool, including any added later, is refused.
 */
export const VM_THREAD_TOOLS: ReadonlySet<string> = new Set([
  "send_to_user",
  "t3_submit_output",
  "t3_background_wait",
]);

/**
 * The server's upkeep of its VM image, absent while current or on a development server. The first
 * VM start fetches a `missing` one (`building`); a `failed` one, the next. Only servers that built
 * the image report a missing tool (`outdated`, or `missing` with a `detail`), which blocks starts.
 * `detail`: the error, or the tool.
 */
export const VmImageStatus = Schema.Struct({
  status: Schema.Literals(["missing", "building", "updating", "failed", "outdated"]),
  detail: Schema.optionalKey(Schema.String),
  /** A failed download's `build.log`, in the image's folder. */
  log: Schema.optionalKey(Schema.String),
});
export type VmImageStatus = typeof VmImageStatus.Type;

/**
 * How a VM's Firecracker is confined on the host, strongest first. `isolated`: its own
 * subordinate uid, no groups, in a bubblewrap jail under Landlock. `contained`: the user's own
 * uid in a sandboxed user unit, under Landlock.
 */
export const VmIsolationLevel = Schema.Literals(["isolated", "contained"]);
export type VmIsolationLevel = typeof VmIsolationLevel.Type;

/**
 * Why VMs don't run isolated, or, without a `level`, why none start. `launcher-missing`: no
 * `f10-vm-launch`, or it failed.
 */
export const VmIsolationReason = Schema.Literals([
  "launcher-missing",
  "landlock-unavailable",
  "userns-unavailable",
  "subids-missing",
]);
export type VmIsolationReason = typeof VmIsolationReason.Type;

/** The level a VM start uses now; absent when the server refuses to start VMs, for `reason`. */
export const VmIsolation = Schema.Struct({
  level: Schema.optionalKey(VmIsolationLevel),
  reason: Schema.optionalKey(VmIsolationReason),
  detail: Schema.optionalKey(Schema.String),
  /** A command that fixes `reason`, to run in a terminal on the server's host. */
  fixCommand: Schema.optionalKey(Schema.String),
});
export type VmIsolation = typeof VmIsolation.Type;

/** Whether this server can run VM threads; `detail` names the missing file, tool or device. */
export const VmAvailability = Schema.Struct({
  available: Schema.Boolean,
  reason: Schema.optionalKey(VmUnavailableReason),
  detail: Schema.optionalKey(Schema.String),
  image: Schema.optionalKey(VmImageStatus),
  /** Absent where VMs can never run, and from servers that predate isolation levels. */
  isolation: Schema.optionalKey(VmIsolation),
});
export type VmAvailability = typeof VmAvailability.Type;

/** Where a VM thread's repository is in its guest. */
export const VM_WORKSPACE_PATH = "/workspace";
const VM_WORKSPACE_CWD_PREFIX = "vm-thread:";
const isThreadId = Schema.is(ThreadId);

/**
 * The `cwd` that names a VM thread's guest workspace to the file RPCs. No host path matches it,
 * so a host service handed it fails instead of reading the project folder.
 */
export const vmWorkspaceCwd = (threadId: ThreadId): string =>
  `${VM_WORKSPACE_CWD_PREFIX}${threadId}`;

/** The thread whose guest workspace `cwd` names, if it names one. */
export const vmWorkspaceThreadId = (cwd: string): ThreadId | undefined => {
  if (!cwd.startsWith(VM_WORKSPACE_CWD_PREFIX)) return undefined;
  const threadId = cwd.slice(VM_WORKSPACE_CWD_PREFIX.length);
  return isThreadId(threadId) ? threadId : undefined;
};

/**
 * A thread's VM, derived from its disk and process, never persisted (see
 * `docs/internals/18_vm-threads.md`). `absent`: no disk, never made or deleted.
 */
export const VmState = Schema.Struct({
  status: Schema.Literals(["absent", "stopped", "starting", "running", "stopping"]),
  /**
   * What a start waits for: `image`, the server updating the VM image; `setup`, the project's
   * VM setup running.
   */
  waitingFor: Schema.optionalKey(Schema.Literals(["image", "setup"])),
  /** On `stopped`: it saved its memory, and the next start resumes what it was running. */
  hibernated: Schema.optionalKey(Schema.Literal(true)),
  /** On `absent`: the thread had a VM until Delete VM removed it. */
  deleted: Schema.optionalKey(Schema.Literal(true)),
  /** The level it runs at, or its disk's home's, once it has one. */
  isolation: Schema.optionalKey(VmIsolationLevel),
  /** Why the last boot failed or the VM stopped by itself; cleared by the next boot. */
  failure: Schema.optionalKey(
    Schema.Struct({
      stage: Schema.Literals(["in-use", "disk", "start", "connect", "exited"]),
      message: Schema.String,
    }),
  ),
});
export type VmState = typeof VmState.Type;

export const VmThreadInput = Schema.Struct({ threadId: ThreadId });

/** The thread's agent is working in its VM; the VM was left as it was. */
export class ThreadVmRunActiveError extends Schema.TaggedError<ThreadVmRunActiveError>()(
  "ThreadVmRunActiveError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "This thread's agent is working in its VM. Stop the turn first.";
  }
}

export class ThreadVmStopError extends Schema.TaggedError<ThreadVmStopError>()(
  "ThreadVmStopError",
  {
    threadId: ThreadId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to stop the thread's VM.";
  }
}

export class ThreadVmDeleteError extends Schema.TaggedError<ThreadVmDeleteError>()(
  "ThreadVmDeleteError",
  {
    threadId: ThreadId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to delete the thread's VM.";
  }
}
