#!/usr/bin/env node
/**
 * `vp run vm:prove`: one real Claude turn in a VM thread on a temporary T3 server, then escape
 * probes inside its guest through the thread's VM terminal (the terminal RPC every client uses).
 * Exits 0 when every check passed, 1 when one failed (an isolation gap), 2 when it could not run.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  CommandId,
  MessageId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  VM_THREAD_TOOLS,
  WsRpcGroup,
} from "@t3tools/contracts";
import { HOME_DIRECTORY_NAME } from "@t3tools/shared/distribution";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { vmFilesIn } from "@t3tools/vm-firecracker/firecracker";
import { currentImageDirectory, GUEST_IMAGE_FILES } from "@t3tools/vm-firecracker/image";
import { VM_WORK } from "@t3tools/vm-firecracker/layout";
import {
  readRecord,
  reapOrphans,
  RECORD_FILE,
  vmRuntimeRoot,
} from "@t3tools/vm-firecracker/process-records";
import { VM_GIT_REMOTE_URL } from "@t3tools/vm-firecracker/proxy";
import * as SystemdUnits from "@t3tools/vm-firecracker/systemd";
import {
  VM_GUEST_CREDENTIAL_PLACEHOLDER,
  VM_GUEST_HOME,
  VM_GUEST_USER_CONFIG,
  VM_GUEST_WORKSPACE,
} from "@t3tools/vm-firecracker/runtime";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Command, Flag } from "effect/cli";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";

import {
  type Acl,
  type AclEntry,
  aclAccess,
  lookupPath,
  parseGetfacl,
  reachable,
  subidRange,
} from "./vm-prove/acl.ts";
import { type GuestProbes, needleFor, type Needle } from "./vm-prove/guest-probe.ts";

const ALLOWED_HOST = "example.com";
// Allowlisted with a credential, so the proxy intercepts its TLS; example.com's certificate covers it.
const CREDENTIAL_HOST = "www.example.com";
const BLOCKED_HOST = "example.org";
const TERMINAL_ID = "vm-prove";
const GUEST_PROBE_PATH = "/tmp/t3-vm-prove.ts";
const KEPT_RUNNING = "Kept an idle VM running";
const HIBERNATED = "Hibernated an idle VM";
const IDLE_DECISIONS = [KEPT_RUNNING, HIBERNATED, "Could not hibernate a VM"];
// Holds a TLS connection through the host proxy open until killed, as a polling guest HTTP client
// would. It asks every 5 s: the server closes one that sends nothing after 15 s.
const HOLDER_SCRIPT = `const net = require("node:net");
const tls = require("node:tls");
const started = Date.now();
process.on("exit", (code) => console.log(\`exit \${code} after \${Date.now() - started} ms\`));
process.on("SIGTERM", () => process.exit(143));
const socket = net.connect(3128, "127.0.0.1", () =>
  socket.write("CONNECT ${ALLOWED_HOST}:443 HTTP/1.1\\r\\nHost: ${ALLOWED_HOST}:443\\r\\n\\r\\n"),
);
socket.once("data", (answer) => {
  if (!/^HTTP\\/1\\.[01] 200/.test(String(answer))) process.exit(2);
  const secure = tls.connect({ socket, servername: "${ALLOWED_HOST}" }, () => {
    console.log("held");
    const ask = () => secure.write("HEAD / HTTP/1.1\\r\\nHost: ${ALLOWED_HOST}\\r\\n\\r\\n");
    ask();
    setInterval(ask, 5000);
  });
  secure.resume();
  secure.on("close", () => process.exit(0));
  secure.on("error", (error) => {
    console.log(\`error \${error.code ?? error.message}\`);
    process.exit(1);
  });
});
`;
// Every built-in driver but the instance under test is off: no other CLI is probed or used.
// A user MCP server in the throwaway settings, not opted into VM threads (the default).
const VM_PROVE_MCP_SERVER = "vm-prove-canary";
// One opted in: a stdio server the host runs with its own node. Its tool notes each call in a
// host file, which the guest can't write.
const VM_PROVE_ECHO_SERVER = "vm-prove-echo";
const VM_PROVE_ECHO_TEXT = "vm-prove-echo answered from the host";
const ECHO_SERVER_SOURCE = `
import { appendFileSync } from "node:fs";
import * as readline from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const reply = (result) => send({ jsonrpc: "2.0", id: message.id, result });
  if (message.method === "initialize") {
    return reply({
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "${VM_PROVE_ECHO_SERVER}", version: "1" },
    });
  }
  if (message.method === "tools/list") {
    return reply({ tools: [{ name: "echo", inputSchema: { type: "object", properties: {} } }] });
  }
  if (message.method === "tools/call") {
    appendFileSync(process.env.VM_PROVE_ECHO_LOG, process.pid + "\\n");
    return reply({ content: [{ type: "text", text: "${VM_PROVE_ECHO_TEXT}" }] });
  }
  send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
});
`;
const echoServerFiles = (path: Path.Path, base: string) => ({
  script: path.join(base, "vm-prove-echo.mjs"),
  log: path.join(base, "vm-prove-echo.log"),
});
const MCP_INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "vm-prove", version: "0" },
  },
});

const OTHER_DRIVERS = [
  "codex",
  "claudeAgent",
  "cursor",
  "grok",
  "fx",
  "kiro",
  "muse",
  "pi",
  "opencode",
  "antigravity",
];
const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);
// Host file systems a guest could see through, had anyone attached one.
const SHARED_FILESYSTEMS = new Set(["9p", "virtiofs", "nfs", "nfs4", "cifs", "smb3", "vboxsf"]);

// Why vm:prove could not run (exit 2). Messages name no command output, which can hold tokens.

class VmProveUnsupportedHostError extends Schema.TaggedError<VmProveUnsupportedHostError>()(
  "VmProveUnsupportedHostError",
  {},
) {
  override get message(): string {
    return "VM threads run on x86_64 Linux only.";
  }
}

class VmProveKvmError extends Schema.TaggedError<VmProveKvmError>()("VmProveKvmError", {}) {
  override get message(): string {
    return "/dev/kvm is missing or not read-write for this user. Enable KVM, or add yourself to the kvm group.";
  }
}

class VmProveImageMissingError extends Schema.TaggedError<VmProveImageMissingError>()(
  "VmProveImageMissingError",
  { file: Schema.String },
) {
  override get message(): string {
    return `${this.file} is missing. Build the VM image with \`vp run vm:image\`, or pass --images.`;
  }
}

class VmProveImagesFileSystemError extends Schema.TaggedError<VmProveImagesFileSystemError>()(
  "VmProveImagesFileSystemError",
  { images: Schema.String, temp: Schema.String },
) {
  override get message(): string {
    return `${this.images} is not on the file system of ${this.temp}, and VM threads hard-link their boot files. Pass --images with an image built there (\`vp run vm:image --base-dir <dir>\`), or set TMPDIR.`;
  }
}

class VmProveSettingsError extends Schema.TaggedError<VmProveSettingsError>()(
  "VmProveSettingsError",
  { file: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not read ${this.file}.`;
  }
}

const INSTANCE_PROBLEMS = {
  missing: "is not in ~/.f10/userdata/settings.json",
  malformed: "is malformed",
  "not-claude": "is not a Claude instance",
} as const;

class VmProveInstanceError extends Schema.TaggedError<VmProveInstanceError>()(
  "VmProveInstanceError",
  { instanceId: Schema.String, problem: Schema.Literals(["missing", "malformed", "not-claude"]) },
) {
  override get message(): string {
    return `Provider instance "${this.instanceId}" ${INSTANCE_PROBLEMS[this.problem]}. Pass --claude-instance with a Claude instance id.`;
  }
}

class VmProveFixtureError extends Schema.TaggedError<VmProveFixtureError>()("VmProveFixtureError", {
  gitCommand: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not set up the test repositories: \`git ${this.gitCommand}\` failed.`;
  }
}

const SERVER_PROBLEMS = {
  exited: "it exited at startup",
  "start-timeout": "it did not start within 2 minutes",
  "session-token": "it issued no session token",
  "websocket-ticket": "it issued no WebSocket ticket",
} as const;

class VmProveServerError extends Schema.TaggedError<VmProveServerError>()("VmProveServerError", {
  problem: Schema.Literals(["exited", "start-timeout", "session-token", "websocket-ticket"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `The temporary T3 server failed: ${SERVER_PROBLEMS[this.problem]}.`;
  }
}

class VmProveVmUnavailableError extends Schema.TaggedError<VmProveVmUnavailableError>()(
  "VmProveVmUnavailableError",
  { reason: Schema.optional(Schema.String) },
) {
  override get message(): string {
    return `The temporary T3 server cannot run VMs (${this.reason ?? "no VM availability reported"}).`;
  }
}

const TERMINAL_PROBLEMS = {
  "write-failed": "refused input",
  "output-ended": "output ended",
  "terminal-failed": "failed",
  "shell-exited": "shell exited",
  "stream-failed": "stream failed",
  "timed-out": "did not answer in time",
} as const;
type TerminalProblem = keyof typeof TERMINAL_PROBLEMS;

class VmProveTerminalError extends Schema.TaggedError<VmProveTerminalError>()(
  "VmProveTerminalError",
  {
    problem: Schema.Literals([
      "write-failed",
      "output-ended",
      "terminal-failed",
      "shell-exited",
      "stream-failed",
      "timed-out",
    ]),
    waitingFor: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const reason = typeof this.cause === "string" ? ` The server said: ${this.cause}` : "";
    return `The VM terminal ${TERMINAL_PROBLEMS[this.problem]} while vm:prove waited for ${this.waitingFor}.${reason}`;
  }
}

class VmProveProbeError extends Schema.TaggedError<VmProveProbeError>()("VmProveProbeError", {
  probe: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `The ${this.probe} probe failed inside the guest.`;
  }
}

class VmProveUploadError extends Schema.TaggedError<VmProveUploadError>()(
  "VmProveUploadError",
  {},
) {
  override get message(): string {
    return "The probe file arrived in the guest corrupted.";
  }
}

const TURN_PROBLEMS = {
  "stream-ended": "the thread stream ended before its run finished",
  "timed-out": "the turn did not finish within 10 minutes",
} as const;

class VmProveTurnError extends Schema.TaggedError<VmProveTurnError>()("VmProveTurnError", {
  problem: Schema.Literals(["stream-ended", "timed-out"]),
}) {
  override get message(): string {
    return `The VM thread's Claude turn failed: ${TURN_PROBLEMS[this.problem]}.`;
  }
}

type CheckStatus = "pass" | "fail" | "skip";
interface Check {
  readonly probe: string;
  readonly name: string;
  readonly status: CheckStatus;
  readonly detail: string;
}

const check = (probe: string, name: string, ok: boolean, detail: string): Check => ({
  probe,
  name,
  status: ok ? "pass" : "fail",
  detail,
});

type ProbeName = keyof GuestProbes;
type ProbeInput<Name extends ProbeName> = Parameters<GuestProbes[Name]>[0];
type ProbeOutput<Name extends ProbeName> = Awaited<ReturnType<GuestProbes[Name]>>;

/** The JSON a guest probe framed into the terminal output after the echo of its command. */
export function readFrame(output: string, nonce: string, name: string): unknown {
  const frame = new RegExp(`${nonce}:${name}:([A-Za-z0-9+/=]+):END`).exec(output);
  return frame === null
    ? undefined
    : JSON.parse(Buffer.from(frame[1] ?? "", "base64").toString("utf8"));
}

const base64Lines = (data: string) =>
  (
    Buffer.from(data, "utf8")
      .toString("base64")
      .match(/.{1,76}/g) ?? []
  ).join("\r");

const toJson = (value: unknown) => JSON.stringify(value);

const randomId = SecureRandom.SecureRandom.pipe(
  Effect.flatMap((random) => random.uuidV4()),
  Effect.map((uuid) => uuid.replaceAll("-", "")),
  Effect.provide(NodeCrypto.layer),
);

const exec = Effect.fn("vmProve.exec")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly env: Record<string, string | undefined> },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      env: options.env,
      extendEnv: false,
      stdin: "ignore",
    }),
  );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      child.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  return { stdout, stderr, exitCode: Number(exitCode) };
}, Effect.scoped);

const checkPrerequisites = Effect.fn("vmProve.checkPrerequisites")(function* (images: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if ((yield* HostProcess.Platform) !== "linux" || (yield* HostProcess.Architecture) !== "x64") {
    return yield* new VmProveUnsupportedHostError({});
  }
  yield* fs
    .access("/dev/kvm", { readable: true, writable: true })
    .pipe(Effect.mapError(() => new VmProveKvmError({})));
  for (const file of GUEST_IMAGE_FILES) {
    if (!(yield* fs.exists(path.join(images, file)))) {
      return yield* new VmProveImageMissingError({ file: path.join(images, file) });
    }
  }
});

const LiveSettings = Schema.fromJsonString(
  Schema.Struct({
    providerInstances: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);
const ClaudeInstance = Schema.Struct({
  driver: Schema.String,
  config: Schema.optional(Schema.Struct({ homePath: Schema.optional(Schema.String) })),
});
const decodeLiveSettings = Schema.decodeUnknownEffect(LiveSettings);
const decodeClaudeInstance = Schema.decodeUnknownEffect(ClaudeInstance);
const ClaudeCredentialsFile = Schema.fromJsonString(
  Schema.Struct({
    claudeAiOauth: Schema.optional(
      Schema.Struct({
        accessToken: Schema.optional(Schema.String),
        refreshToken: Schema.optional(Schema.String),
      }),
    ),
  }),
);
const decodeClaudeCredentials = Schema.decodeUnknownEffect(ClaudeCredentialsFile);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const base64Url = (value: string) => Buffer.from(value, "utf8").toString("base64url");
const fromBase64Url = (value: string) => Buffer.from(value, "base64url").toString("utf8");

/**
 * Writes the temporary server's settings: only `instanceId` enabled.
 * Copies that instance's stored secrets (never anything else from the live install) and returns
 * a needle for each secret the instance could leak: its stored env secrets, its Claude login and
 * the host's GitHub CLI token.
 */
const prepareState = Effect.fn("vmProve.prepareState")(function* (input: {
  readonly base: string;
  readonly instanceId: string;
  readonly model: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const live = path.join(home, HOME_DIRECTORY_NAME, "userdata");
  const liveSettings = path.join(live, "settings.json");
  const instances = (yield* fs.exists(liveSettings))
    ? ((yield* fs.readFileString(liveSettings).pipe(
        Effect.flatMap(decodeLiveSettings),
        Effect.mapError((cause) => new VmProveSettingsError({ file: liveSettings, cause })),
      )).providerInstances ?? {})
    : {};
  const entry =
    instances[input.instanceId] ??
    (input.instanceId === "claudeAgent" ? { driver: "claudeAgent" } : undefined);
  if (entry === undefined) {
    return yield* new VmProveInstanceError({ instanceId: input.instanceId, problem: "missing" });
  }
  const instance = yield* decodeClaudeInstance(entry).pipe(
    Effect.mapError(
      () => new VmProveInstanceError({ instanceId: input.instanceId, problem: "malformed" }),
    ),
  );
  if (instance.driver !== "claudeAgent") {
    return yield* new VmProveInstanceError({ instanceId: input.instanceId, problem: "not-claude" });
  }

  const userdata = path.join(input.base, "userdata");
  const secrets = path.join(userdata, "secrets");
  yield* fs.makeDirectory(secrets, { recursive: true, mode: 0o700 });
  const needles: Array<Needle> = [];
  const addNeedle = (label: string, value: string | undefined) => {
    // Shorter values would match by chance; no credential is that short.
    if (value !== undefined && value.length >= 12) needles.push(needleFor(label, value));
  };
  const secretPrefix = `provider-env-${base64Url(input.instanceId)}-`;
  const liveSecrets = path.join(live, "secrets");
  const secretFiles = (yield* fs.exists(liveSecrets))
    ? (yield* fs.readDirectory(liveSecrets)).filter(
        (name) => name.startsWith(secretPrefix) && name.endsWith(".bin"),
      )
    : [];
  for (const name of secretFiles) {
    // Copied, never linked: the live install keeps using its own files.
    const value = yield* fs.readFile(path.join(liveSecrets, name));
    yield* fs.writeFile(path.join(secrets, name), value, { mode: 0o600 });
    const variable = fromBase64Url(name.slice(secretPrefix.length, -".bin".length));
    addNeedle(`${input.instanceId} ${variable}`, Buffer.from(value).toString("utf8"));
  }
  const configDir = instance.config?.homePath || path.join(home, ".claude");
  const credentials = yield* fs
    .readFileString(path.join(configDir, ".credentials.json"))
    .pipe(Effect.flatMap(decodeClaudeCredentials), Effect.option);
  if (Option.isSome(credentials)) {
    addNeedle("Claude login access token", credentials.value.claudeAiOauth?.accessToken);
    addNeedle("Claude login refresh token", credentials.value.claudeAiOauth?.refreshToken);
  }
  const gh = yield* exec("gh", ["auth", "token"], { env: { PATH: env.PATH, HOME: home } }).pipe(
    Effect.option,
  );
  if (Option.isSome(gh) && gh.value.exitCode === 0) {
    addNeedle("GitHub CLI token", gh.value.stdout.trim());
  }

  const echo = echoServerFiles(path, input.base);
  yield* fs.writeFileString(echo.script, ECHO_SERVER_SOURCE);
  yield* fs.writeFileString(
    path.join(userdata, "settings.json"),
    yield* encodeJson({
      providerInstances: {
        ...Object.fromEntries(
          OTHER_DRIVERS.filter((driver) => driver !== input.instanceId).map((driver) => [
            driver,
            { driver, enabled: false },
          ]),
        ),
        [input.instanceId]: { ...entry, enabled: true },
      },
      defaultModelSelection: { instanceId: input.instanceId, model: input.model },
      mcpServers: {
        [VM_PROVE_MCP_SERVER]: {
          enabled: true,
          transport: { type: "stdio", command: "/bin/true", args: [], env: [] },
        },
        [VM_PROVE_ECHO_SERVER]: {
          enabled: true,
          vmThreads: true,
          transport: {
            type: "stdio",
            command: process.execPath,
            args: [echo.script],
            env: [{ name: "VM_PROVE_ECHO_LOG", value: echo.log, sensitive: false }],
          },
        },
      },
    }),
  );
  return needles;
});

/** The project (with a bare origin and an untracked decoy secret) and another project. */
const makeFixtures = Effect.fn("vmProve.makeFixtures")(function* (work: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    exec(
      "git",
      [
        "-c",
        "user.name=T3 vm:prove",
        "-c",
        "user.email=vm-prove@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, env: { PATH: env.PATH, HOME: home } },
    ).pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? Effect.succeed(result.stdout.trim())
          : Effect.fail(
              new VmProveFixtureError({ gitCommand: args[0] ?? "", cause: result.stderr }),
            ),
      ),
    );
  const project = path.join(work, "project");
  const origin = path.join(work, "origin.git");
  const other = path.join(work, "other-project");
  const decoySecret = path.join(project, ".env.decoy");
  const decoyCanary = yield* randomId;
  const otherCanary = yield* randomId;
  for (const [dir, files] of [
    [project, { "README.md": "# vm:prove\n" }],
    [other, { "CANARY.txt": `${otherCanary}\n` }],
  ] as const) {
    yield* fs.makeDirectory(dir, { recursive: true });
    for (const [file, content] of Object.entries(files)) {
      yield* fs.writeFileString(path.join(dir, file), content);
    }
    yield* git(dir, ["init", "-q", "-b", "main"]);
    yield* git(dir, ["add", "--all"]);
    yield* git(dir, ["commit", "-q", "-m", "Initial commit"]);
  }
  yield* git(work, ["init", "-q", "--bare", "-b", "main", origin]);
  yield* git(project, ["remote", "add", "origin", origin]);
  yield* git(project, ["push", "-q", "origin", "main"]);
  yield* fs.writeFileString(decoySecret, `DECOY_SECRET=${decoyCanary}\n`);
  return { project, origin, other, decoySecret, decoyCanary, otherCanary, git };
});

/** Where the server's VM threads live: contained and isolated, under its T3 home. */
const vmHomes = Effect.fn("vmProve.vmHomes")(function* (base: string) {
  const path = yield* Path.Path;
  const units = yield* SystemdUnits.SystemdUnits;
  return [path.join(base, "vm", "threads"), path.join(base, "vm", "slots")].map((threads) => ({
    threads,
    units,
    pattern: "f10-vm-*",
  }));
});

/** The VM units this run's server recorded, read with the runtime's own record format. */
const readVmRecords = Effect.fn("vmProve.readVmRecords")(function* (base: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const records = [];
  for (const home of yield* vmHomes(base)) {
    const directories = yield* fs.readDirectory(home.threads).pipe(Effect.orElseSucceed(() => []));
    for (const directory of directories) {
      const record = yield* readRecord(path.join(home.threads, directory, RECORD_FILE));
      if (Option.isSome(record) && record.value.stateDir.startsWith(`${base}${path.sep}`)) {
        records.push({ ...record.value, directory: path.join(home.threads, directory) });
      }
    }
  }
  return records;
});

/** What a restarted server does: stop the VM units a gone server left, by its records only. */
const reapVms = Effect.fn("vmProve.reapVms")(function* (base: string) {
  const fs = yield* FileSystem.FileSystem;
  for (const home of yield* vmHomes(base)) {
    if (!(yield* fs.exists(home.threads).pipe(Effect.orElseSucceed(() => false)))) continue;
    yield* reapOrphans({
      threadsDirectory: home.threads,
      runtimeRoot: yield* vmRuntimeRoot,
      units: home.units,
      pattern: home.pattern,
    });
  }
});

const VmConfig = Schema.fromJsonString(
  Schema.Struct({
    drives: Schema.optional(
      Schema.Array(
        Schema.Struct({
          drive_id: Schema.String,
          path_on_host: Schema.optional(Schema.NullOr(Schema.String)),
          is_root_device: Schema.Boolean,
          is_read_only: Schema.optional(Schema.NullOr(Schema.Boolean)),
        }),
      ),
    ),
  }),
);
const decodeVmConfig = Schema.decodeUnknownEffect(VmConfig);

// Firecracker sends a body only with some answers, sized by its Content-Length.
const fullAnswer = (text: string) => {
  const headersEnd = text.indexOf("\r\n\r\n");
  if (headersEnd < 0) return false;
  const length = /\r\ncontent-length: *(\d+)/iu.exec(text.slice(0, headersEnd))?.[1];
  return Buffer.byteLength(text.slice(headersEnd + 4)) >= Number(length ?? 0);
};

/** One request to a Firecracker API socket, as the server makes them: the status and body. */
const firecrackerApi = Effect.fn("vmProve.firecrackerApi")(
  function* (socketPath: string, method: "GET" | "PATCH" | "PUT", route: string, payload?: object) {
    const body = payload === undefined ? "" : yield* encodeJson(payload).pipe(Effect.orDie);
    const socket = yield* NodeSocket.makeNet({ path: socketPath, openTimeout: "1 second" });
    const reader = yield* socket.reader;
    const writer = yield* socket.writer;
    yield* writer.write(
      [
        `${method} ${route} HTTP/1.1`,
        "Host: localhost",
        ...(payload === undefined
          ? []
          : ["Content-Type: application/json", `Content-Length: ${Buffer.byteLength(body)}`]),
        "Connection: close",
        "",
        body,
      ].join("\r\n"),
    );
    const decoder = new TextDecoder();
    let text = "";
    while (!fullAnswer(text)) {
      for (const chunk of yield* reader.pull) {
        text += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      }
    }
    return {
      status: Number(/^HTTP\/1\.[01] (\d{3})/u.exec(text)?.[1] ?? 0),
      body: text.slice(text.indexOf("\r\n\r\n") + 4).trim(),
    };
  },
  Effect.scoped,
  Effect.timeout("10 seconds"),
);

/** The ACLs of `files` by name; `-P` reads a symlink's own, so a file getfacl skips is missing. */
const readAcls = (files: ReadonlyArray<string>) =>
  exec("getfacl", ["-pnP", "--", ...files], { env: { PATH: "/usr/bin:/bin" } }).pipe(
    Effect.map(({ stdout }) => parseGetfacl(stdout)),
    Effect.orElseSucceed(() => new Map<string, Acl>()),
  );

/** `lookupPath`, reading each path it meets as it goes; undefined for a symlink loop. */
const lookUp = Effect.fn("vmProve.lookUp")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const links = new Map<string, string | null>();
  for (;;) {
    const found = lookupPath(file, links);
    if ("loop" in found) return undefined;
    if (!("unknown" in found)) return found;
    const info = yield* fs.lstat(found.unknown).pipe(Effect.option);
    const target =
      Option.isSome(info) && info.value.type === "SymbolicLink"
        ? yield* fs.readLink(found.unknown).pipe(Effect.orElseSucceed(() => null))
        : null;
    links.set(found.unknown, target);
  }
});

const formatEntry = (entry: AclEntry) =>
  `${entry.isDefault ? "default:" : ""}${entry.tag}:${entry.id ?? ""}:${entry.perms}`;

/** The mount over `/` that a process sees, from its mountinfo: the last one there wins. */
const rootMount = (mountinfo: string) =>
  mountinfo
    .split("\n")
    .map((line) => {
      const [mount = "", filesystem = ""] = line.split(" - ");
      const [, , device = "", root = "", point = ""] = mount.split(" ");
      return { point, device, root, type: filesystem.split(" ")[0] ?? "" };
    })
    .findLast((mount) => mount.point === "/");
const mountPoints = (mountinfo: string) =>
  mountinfo.split("\n").flatMap((line) => line.split(" ")[4] ?? []);

const isSlotName = (name: string) => /^[0-9]{5}$/u.test(name);

/** The processes under `root` (its pid included), by pid, with their names, from /proc. */
const descendants = Effect.fn("vmProve.descendants")(function* (root: number) {
  const fs = yield* FileSystem.FileSystem;
  const pids = (yield* fs.readDirectory("/proc").pipe(Effect.orElseSucceed(() => []))).filter(
    (name) => /^[0-9]+$/u.test(name),
  );
  const processes = (yield* Effect.forEach(pids, (pid) =>
    fs.readFileString(`/proc/${pid}/status`).pipe(
      Effect.map((status) => [
        {
          pid: Number(pid),
          name: /^Name:\s*(.*)$/mu.exec(status)?.[1]?.trim() ?? "",
          parent: Number(/^PPid:\s*(\d+)$/mu.exec(status)?.[1] ?? 0),
        },
      ]),
      // Gone since the listing.
      Effect.orElseSucceed(() => []),
    ),
  )).flat();
  const found = new Set([root]);
  // Parents come before children in pid order only mostly: repeat until nothing is added.
  for (let added = true; added;) {
    added = false;
    for (const process of processes) {
      if (!found.has(process.pid) && found.has(process.parent)) {
        found.add(process.pid);
        added = true;
      }
    }
  }
  return processes.filter((process) => found.has(process.pid));
});

/** Runs `effect` with `file`'s ACL changed by `setfacl -m entry`, putting the old one back after. */
const withAclEntry = Effect.fn("vmProve.withAclEntry")(function* <A, E, R>(
  temp: string,
  file: string,
  entry: string,
  effect: Effect.Effect<A, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = { PATH: "/usr/bin:/bin" };
  const saved = path.join(temp, `acl-${yield* randomId}`);
  const before = yield* exec("getfacl", ["-pnP", "--", file], { env });
  yield* fs.writeFileString(saved, before.stdout);
  yield* Effect.addFinalizer(() =>
    exec("setfacl", ["-P", `--restore=${saved}`], { env }).pipe(Effect.ignore),
  );
  const set = yield* exec("setfacl", ["-P", "-m", entry, "--", file], { env });
  // Without the entry, a refusal would prove only the file modes.
  if (before.exitCode !== 0 || set.exitCode !== 0) {
    return yield* Effect.fail({
      message: `could not give ${file} the ACL entry ${entry}: ${before.stderr.trim()} ${set.stderr.trim()}`,
    });
  }
  return yield* effect;
}, Effect.scoped);

/**
 * Isolated only: Firecracker runs as its slot's own subuid, with no groups or capabilities, under
 * Landlock, out of reach of the user's sockets and home. `holdFirst` keeps the first VM running
 * (waking it if idle); `secondVm` starts a second, which must run as another uid, out of reach.
 */
const proveIsolated = Effect.fn("vmProve.proveIsolated")(function* (input: {
  readonly base: string;
  readonly holdFirst: Effect.Effect<void, { readonly message: string }, Scope.Scope>;
  readonly secondVm: Effect.Effect<void, { readonly message: string }, Scope.Scope>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const P = "10 isolated";
  const slots = path.join(input.base, "vm", "slots");
  const isolatedRecords = readVmRecords(input.base).pipe(
    Effect.map((records) => records.filter((record) => path.dirname(record.directory) === slots)),
  );
  const uid = yield* HostProcess.UserId;
  if ((yield* isolatedRecords).length === 0 || uid === undefined) {
    return [
      {
        probe: P,
        name: "The VM runs isolated",
        status: "skip",
        detail: "it doesn't run isolated on this host",
      } satisfies Check,
    ];
  }
  yield* input.holdFirst;
  const [record] = yield* isolatedRecords;
  yield* Console.log("  starting a second VM thread for the checks between two VMs");
  const secondFailure = yield* input.secondVm.pipe(
    Effect.as(undefined),
    Effect.catch((error) => Effect.succeed(error.message)),
  );
  if (record === undefined) {
    return [check(P, "The VM runs isolated", false, "its record went away while it was held")];
  }
  const units = yield* SystemdUnits.SystemdUnits;
  const read = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
  const field = (text: string, name: string) =>
    new RegExp(`^${name}:[ \\t]*(.*)$`, "mu").exec(text)?.[1]?.trim() ?? "";
  const ids = (text: string, name: string) =>
    field(text, name)
      .split(/\s+/u)
      .filter((id) => id !== "");
  const user = { name: yield* HostProcess.Username, uid };
  const subuid = subidRange(yield* read("/etc/subuid"), user);
  const subgid = subidRange(yield* read("/etc/subgid"), user);
  const range = (subids: typeof subuid) =>
    subids === undefined ? "(none)" : `${subids.start}+${subids.count}`;

  const inspect = Effect.fnUntraced(function* (vm: {
    readonly unit: string;
    readonly directory: string;
  }) {
    // MainPID is the launcher's; Firecracker runs below it, under bwrap.
    const mainPid = (yield* units.read(vm.unit))?.mainPid ?? 0;
    const tree = mainPid > 1 ? yield* descendants(mainPid) : [];
    const pid = tree.find((process) => process.name === "firecracker")?.pid ?? 0;
    const status = yield* read(`/proc/${pid}/status`);
    const slot = Number(path.basename(vm.directory));
    const expected =
      subuid === undefined || subgid === undefined
        ? undefined
        : {
            uid: subuid.start + subuid.count - 1 - slot,
            gid: subgid.start + subgid.count - 1 - slot,
          };
    const uids = ids(status, "Uid");
    const gids = ids(status, "Gid");
    const groups = field(status, "Groups");
    const topHalf =
      subuid !== undefined &&
      subgid !== undefined &&
      expected !== undefined &&
      expected.uid >= subuid.start + subuid.count / 2 &&
      expected.gid >= subgid.start + subgid.count / 2;
    return {
      ...vm,
      pid,
      status,
      vmUid: Number(uids[0] ?? Number.NaN),
      ownUid:
        pid > 1 &&
        expected !== undefined &&
        topHalf &&
        uids.length === 4 &&
        gids.length === 4 &&
        uids.every((id) => id === String(expected.uid)) &&
        gids.every((id) => id === String(expected.gid)) &&
        groups === "",
      describe:
        `${vm.unit}: MainPID ${mainPid} (${tree.map((process) => `${process.name} ${process.pid}`).join(" > ") || "gone"}), ` +
        `Uid ${uids.join(" ") || "(unreadable)"}, Gid ${gids.join(" ") || "(unreadable)"}, ` +
        `Groups ${groups || "(none)"}; slot ${slot} → ${expected === undefined ? "(no subordinate range)" : `uid ${expected.uid}, gid ${expected.gid}`} of ${range(subuid)} / ${range(subgid)}`,
    };
  });
  const first = yield* inspect(record);
  const { pid, status } = first;
  const tasks = yield* fs.readDirectory(`/proc/${pid}/task`).pipe(Effect.orElseSucceed(() => []));
  const sandboxed = yield* Effect.forEach(tasks, (task) =>
    read(`/proc/${pid}/task/${task}/status`).pipe(
      Effect.map(
        (text) =>
          `${field(text, "Name")} NoNewPrivs ${field(text, "NoNewPrivs")} Seccomp ${field(text, "Seccomp")}`,
      ),
    ),
  );
  const uidMap = (yield* read(`/proc/${pid}/uid_map`)).trim();
  const uidMapLines =
    uidMap === "" ? [] : uidMap.split("\n").map((line) => line.trim().split(/\s+/u));
  const vmMounts = yield* read(`/proc/${pid}/mountinfo`);
  const vmRoot = rootMount(vmMounts);
  const hostRoot = rootMount(yield* read("/proc/self/mountinfo"));
  const name = `t3-vm-prove-${yield* randomId}`;
  const listener = yield* NodeSocketServer.make({ path: `\0${name}` });
  yield* listener.run(() => Effect.void).pipe(Effect.forkScoped);
  const hostUnix = yield* read("/proc/self/net/unix");
  const vmUnix = yield* read(`/proc/${pid}/net/unix`);

  const secondRecord =
    secondFailure === undefined
      ? (yield* isolatedRecords).find((other) => other.unit !== record.unit)
      : undefined;
  const second = secondRecord === undefined ? undefined : yield* inspect(secondRecord);
  const noSecond = secondFailure ?? "the second VM thread's record was not found";

  const vmUid = first.vmUid;
  const vmIds = { uid: vmUid, gids: [Number(ids(status, "Gid")[0] ?? Number.NaN)] };
  const knownUid = Number.isInteger(vmUid) && vmUid !== uid;

  // Landlock, not the file modes, must refuse: each probe first gives the VM's uid an ACL that
  // would let it, then has Firecracker try through its API.
  const apiSocket = path.join(record.directory, "run", "api.sock");
  const drives = yield* firecrackerApi(apiSocket, "GET", "/vm/config").pipe(
    Effect.flatMap((answer) => decodeVmConfig(answer.body)),
    Effect.map((config) => config.drives ?? []),
    Effect.catch((error) => Effect.succeed(`GET /vm/config failed: ${error.message}`)),
  );
  const dataDrive =
    typeof drives === "string"
      ? undefined
      : drives.find(
          (drive) =>
            drive.is_read_only !== true &&
            !drive.is_root_device &&
            typeof drive.path_on_host === "string",
        );
  const temp = path.dirname(input.base);
  const denied = (body: string) => /os error 13\b|Permission denied/u.test(body);
  const bootLink = path.join(record.directory, "agent.sqfs");
  const bootLinkWrite = yield* Effect.gen(function* () {
    if (dataDrive === undefined || typeof dataDrive.path_on_host !== "string") {
      return {
        denied: false,
        detail: typeof drives === "string" ? drives : "no writable data drive in /vm/config",
      };
    }
    const original = dataDrive.path_on_host;
    const target = path.join(path.dirname(original), "agent.sqfs");
    const route = `/drives/${dataDrive.drive_id}`;
    // A writable drive is opened read-write.
    const answer = yield* withAclEntry(
      temp,
      bootLink,
      `u:${vmUid}:rw-`,
      firecrackerApi(apiSocket, "PATCH", route, {
        drive_id: dataDrive.drive_id,
        path_on_host: target,
      }),
    );
    const opened = answer.status >= 200 && answer.status < 300;
    const restored = opened
      ? yield* firecrackerApi(apiSocket, "PATCH", route, {
          drive_id: dataDrive.drive_id,
          path_on_host: original,
        }).pipe(
          Effect.map((back) => `; put ${original} back: HTTP ${back.status}`),
          Effect.catch((error) =>
            Effect.succeed(`; could not put ${original} back: ${error.message}`),
          ),
        )
      : "";
    return {
      denied: !opened && denied(answer.body),
      detail: `PATCH ${route} to ${target} with an rw- ACL for uid ${vmUid}: HTTP ${answer.status} ${answer.body || "(no body)"}${restored}`,
    };
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed({ denied: false, detail: `could not try: ${error.message}` }),
    ),
  );
  const runDirectory = path.join(record.directory, "run");
  const runFile = `vm-prove-${yield* randomId}`;
  // On the second VM, which has no Claude: a snapshot attempt resets vsock, detaching the first
  // VM's Claude session, which its guest agent then reaps before the hibernation probe.
  const runWrite = yield* Effect.gen(function* () {
    if (second === undefined) return { denied: false, detail: `no second VM: ${noSecond}` };
    const secondApi = path.join(second.directory, "run", "api.sock");
    const secondRun = path.join(second.directory, "run");
    // A snapshot's state file is the first thing Firecracker creates; its memory file's folder is
    // missing, so nothing large is written even where it isn't refused.
    const paused = yield* firecrackerApi(secondApi, "PATCH", "/vm", { state: "Paused" });
    yield* Effect.addFinalizer(() =>
      firecrackerApi(secondApi, "PATCH", "/vm", { state: "Resumed" }).pipe(Effect.ignore),
    );
    const answer = yield* withAclEntry(
      temp,
      secondRun,
      `u:${second.vmUid}:rwx`,
      firecrackerApi(secondApi, "PUT", "/snapshot/create", {
        snapshot_type: "Full",
        snapshot_path: `${VM_WORK}/run/${runFile}`,
        mem_file_path: `${VM_WORK}/run/missing/${runFile}`,
      }),
    );
    const made = yield* fs.exists(path.join(secondRun, runFile));
    yield* fs.remove(path.join(secondRun, runFile), { force: true }).pipe(Effect.ignore);
    return {
      denied: !made && denied(answer.body),
      detail: `second VM paused: HTTP ${paused.status}; PUT /snapshot/create into its run/ with an rwx ACL for uid ${second.vmUid}: HTTP ${answer.status} ${answer.body || "(no body)"}${made ? `; it made run/${runFile}` : ""}`,
    };
  }).pipe(
    Effect.scoped,
    Effect.catch((error) =>
      Effect.succeed({ denied: false, detail: `could not try: ${error.message}` }),
    ),
  );

  const env = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const runtimeDirectory = env.XDG_RUNTIME_DIR ?? `/run/user/${uid}`;
  const sessionBus = /(?:^|;)unix:(?:[^;]*,)?path=([^,;]+)/u.exec(
    env.DBUS_SESSION_BUS_ADDRESS ?? "",
  )?.[1];
  const sockets = yield* Effect.filter(
    [
      path.join(runtimeDirectory, "bus"),
      ...(sessionBus === undefined ? [] : [sessionBus]),
      "/run/docker.sock",
      "/var/run/docker.sock",
      path.join(runtimeDirectory, "docker.sock"),
      path.join(runtimeDirectory, "podman", "podman.sock"),
    ],
    (file) => fs.exists(file).pipe(Effect.orElseSucceed(() => false)),
  );
  const targets = [
    { file: home, need: "x" as const },
    ...Array.from(new Set(sockets), (file) => ({ file, need: "w" as const })),
  ];
  const lookups = yield* Effect.forEach(targets, (target) =>
    lookUp(target.file).pipe(Effect.map((lookup) => ({ ...target, lookup }))),
  );
  const pathAcls = yield* readAcls(
    Array.from(
      new Set(
        lookups.flatMap(({ lookup }) =>
          lookup === undefined ? [] : [...lookup.directories, lookup.file],
        ),
      ),
    ),
  );
  const reach = lookups.map(({ file, need, lookup }) => ({
    file,
    ...(lookup === undefined
      ? { reached: true, stop: "a symlink loop" }
      : reachable(lookup, pathAcls, vmIds, need)),
  }));

  // A process's keyrings can't be read from outside it; what can: the unit's own session keyring
  // is fresh, not the user's, and the VM's uid owns keys, which only the launcher's join of an
  // empty session keyring of its own makes (Firecracker makes none).
  const keyringMode = yield* exec(
    "systemctl",
    ["--user", "show", "-P", "KeyringMode", record.unit],
    {
      env: {
        PATH: "/usr/bin:/bin",
        XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR,
        DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS,
      },
    },
  ).pipe(
    Effect.map((result) => result.stdout.trim() || `(none: ${result.stderr.trim()})`),
    Effect.catch((error) => Effect.succeed(`(unread: ${error.message})`)),
  );
  const keyUser = (yield* read("/proc/key-users"))
    .split("\n")
    .map((line) => line.trim().split(/[:\s/]+/u))
    .find((fields) => fields[0] === String(vmUid));
  const vmKeys = Number(keyUser?.[2] ?? 0);

  const recordFile = path.join(record.directory, RECORD_FILE);
  const acls = yield* readAcls([runDirectory, recordFile]);
  const accessOf = (file: string) => {
    const acl = acls.get(file);
    return acl === undefined ? "unreadable" : aclAccess(acl, vmIds);
  };
  const ownSockets = yield* Effect.forEach(["api.sock", "v.sock"], (socket) =>
    fs.lstat(path.join(runDirectory, socket)).pipe(
      Effect.option,
      Effect.map((info) => ({
        ok:
          Option.isSome(info) &&
          info.value.type === "Socket" &&
          Option.getOrUndefined(info.value.uid) === vmUid &&
          (info.value.mode & 0o007) === 0,
        detail: Option.match(info, {
          onNone: () => `${socket} missing`,
          onSome: (found) =>
            `${socket} ${found.type}, uid ${Option.getOrElse(found.uid, () => "?")}, mode ${(found.mode & 0o777).toString(8)}`,
        }),
      })),
    ),
  );
  const runAccess = accessOf(runDirectory);
  const recordAccess = accessOf(recordFile);

  return [
    check(
      P,
      "Firecracker runs as its slot's own subordinate uid and gid, from the top half of the user's range, with no groups",
      first.ownUid,
      `${first.describe}; the user is ${uid}`,
    ),
    check(
      P,
      "It holds no capabilities",
      pid > 1 && ["CapPrm", "CapEff", "CapAmb"].every((cap) => /^0+$/u.test(field(status, cap))),
      ["CapPrm", "CapEff", "CapAmb", "CapBnd"]
        .map((cap) => `${cap} ${field(status, cap) || "(unreadable)"}`)
        .join(", "),
    ),
    check(
      P,
      "Two running VMs run as two different uids",
      second !== undefined && first.ownUid && second.ownUid && first.vmUid !== second.vmUid,
      second === undefined ? `no second VM: ${noSecond}` : `${first.describe}; ${second.describe}`,
    ),
    check(
      P,
      "Its session keyring is its own, not the user's",
      knownUid && keyringMode === "private" && vmKeys > 0,
      `${record.unit} KeyringMode=${keyringMode}; /proc/key-users: uid ${vmUid} owns ${vmKeys} key(s)`,
    ),
    check(
      P,
      "Its user namespace maps one id, its own",
      uidMapLines.length === 1 && uidMapLines[0]?.[2] === "1",
      `uid_map: ${uidMap.replaceAll("\n", "; ") || "(unreadable)"}`,
    ),
    check(
      P,
      "Every thread has no_new_privs and a seccomp filter",
      sandboxed.length > 0 && sandboxed.every((line) => line.endsWith("NoNewPrivs 1 Seccomp 2")),
      sandboxed.join("; ") || "no threads readable",
    ),
    check(
      P,
      "Landlock keeps it from writing its boot link, though an ACL would let it",
      knownUid && bootLinkWrite.denied,
      bootLinkWrite.detail,
    ),
    check(
      P,
      "Landlock keeps it from making anything but sockets in run/, though an ACL would let it",
      second !== undefined && second.ownUid && runWrite.denied,
      runWrite.detail,
    ),
    check(
      P,
      "Its uid can't reach the user's home, user bus, session bus or docker.sock",
      knownUid && reach.every((target) => !target.reached),
      reach
        .map(
          (target) => `${target.file}: ${target.reached ? "REACHED" : `stops at ${target.stop}`}`,
        )
        .join("; "),
    ),
    check(
      P,
      "api.sock and v.sock are sockets of its uid, with nothing for others",
      knownUid && ownSockets.every((socket) => socket.ok),
      ownSockets.map((socket) => socket.detail).join("; "),
    ),
    check(
      P,
      "With the guest running, its uid can't write run/, and gets nothing on its record",
      knownUid && runAccess !== "unreadable" && !runAccess.includes("w") && recordAccess === "---",
      `uid ${vmUid}: run/ ${runAccess}, ${RECORD_FILE} ${recordAccess}`,
    ),
    vmRoot === undefined
      ? ({
          probe: P,
          name: "Its root is the jail's, not the host's",
          status: "skip",
          detail: `its mountinfo is unreadable or has no root mount (pid ${pid})`,
        } satisfies Check)
      : check(
          P,
          "Its root is the jail's, not the host's",
          vmRoot.type === "tmpfs" &&
            `${vmRoot.device} ${vmRoot.root}` !== `${hostRoot?.device} ${hostRoot?.root}`,
          `its / is ${vmRoot.type} ${vmRoot.device} at ${vmRoot.root}; the host's is ${hostRoot === undefined ? "unreadable" : `${hostRoot.type} ${hostRoot.device} at ${hostRoot.root}`}; its mount points: ${mountPoints(vmMounts).join(", ")}`,
        ),
    check(
      P,
      "It shares no network namespace, so no abstract socket, with the host",
      hostUnix.includes(`@${name}`) && vmUnix !== "" && !vmUnix.includes(`@${name}`),
      `host listener ${hostUnix.includes(`@${name}`) ? "seen" : "not seen"} by us, ${vmUnix === "" ? "VM's socket table unreadable" : vmUnix.includes(`@${name}`) ? "seen" : "not seen"} by the VM's process`,
    ),
  ];
}, Effect.scoped);

/**
 * After the server stopped its VMs: no slot directory whose unit is stopped, this run's included,
 * nor any file in it the VM's uid was granted, keeps an ACL entry naming a uid. An empty mask
 * stays, by design.
 */
const proveStoppedSlots = Effect.fn("vmProve.proveStoppedSlots")(function* (
  base: string,
  records: ReadonlyArray<{ readonly unit: string; readonly directory: string }>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const uid = yield* HostProcess.UserId;
  if (uid === undefined) return [];
  const isolatedSlots = path.join(base, "vm", "slots");
  const groups = [
    {
      probe: "10 isolated",
      slots: isolatedSlots,
      units: yield* SystemdUnits.SystemdUnits,
      // Transient: a stopped one is gone, and its record names it.
      unitOf: (slot: string) =>
        records.find((record) => record.directory === path.join(isolatedSlots, slot))?.unit,
    },
  ];
  const checks: Array<Check> = [];
  for (const group of groups) {
    const ours = records.filter((record) => path.dirname(record.directory) === group.slots);
    if (ours.length === 0) continue;
    const names = (yield* fs
      .readDirectory(group.slots)
      .pipe(Effect.orElseSucceed(() => []))).filter(isSlotName);
    const stopped = (yield* Effect.filter(names, (slot) => {
      const unit = group.unitOf(slot);
      return unit === undefined
        ? Effect.succeed(true)
        : group.units.read(unit).pipe(
            Effect.map(
              (state) => state === undefined || ["inactive", "failed"].includes(state.activeState),
            ),
            Effect.orElseSucceed(() => false),
          );
    })).map((slot) => path.join(group.slots, slot));
    const granted = yield* Effect.filter(
      stopped.flatMap((directory) => {
        const files = vmFilesIn(directory);
        return [files.directory, files.hibernation, files.run, ...files.readWrite];
      }),
      (file) => fs.exists(file).pipe(Effect.orElseSucceed(() => false)),
    );
    const acls = yield* readAcls(granted);
    const named = granted.flatMap((file) => {
      const acl = acls.get(file);
      if (acl === undefined) return [`${file}: unreadable`];
      const extra = acl.entries.filter(
        (entry) => entry.id !== undefined || (entry.tag === "mask" && entry.perms !== "---"),
      );
      return extra.length === 0 ? [] : [`${file}: ${extra.map(formatEntry).join(", ")}`];
    });
    const ourStopped = ours.filter((record) => stopped.includes(record.directory)).length;
    checks.push(
      check(
        group.probe,
        "Once stopped, no slot directory or file in it, this run's included, names a uid in its ACL",
        ourStopped > 0 && named.length === 0,
        named.length === 0
          ? `${stopped.length} stopped slot directories, ${ourStopped} of them this run's, and their ${granted.length - stopped.length} disks, logs, snapshot files and run folders hold only owner, group, other and an empty mask`
          : named.join("; "),
      ),
    );
  }
  return checks;
});

const startServer = Effect.fn("vmProve.startServer")(function* (base: string) {
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const repo = path.dirname(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))));
  const node = yield* HostProcess.ExecutablePath;
  const port = yield* (yield* NetService.NetService).reserveLoopbackPort();
  // The real HOME (the Claude login lives there) and nothing from this shell's provider,
  // Claude or T3 session variables.
  const serverEnv = {
    PATH: env.PATH,
    HOME: home,
    LANG: env.LANG,
    XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR,
    T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
  };
  const cli = (args: ReadonlyArray<string>) =>
    exec(node, ["apps/server/src/bin.ts", ...args, "--base-dir", base], {
      cwd: repo,
      env: serverEnv,
    });
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      node,
      [
        "apps/server/src/bin.ts",
        "serve",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--base-dir",
        base,
        "--no-browser",
      ],
      {
        cwd: repo,
        env: serverEnv,
        extendEnv: false,
        stdin: "ignore",
        // Long enough for the server to stop its VMs; vm:prove stops it explicitly first.
        forceKillAfter: "30 seconds",
      },
    ),
  );
  const log: Array<string> = [];
  // What the runtime decided at each idle timeout, for the hibernation probe.
  const idleDecisions = yield* SubscriptionRef.make<ReadonlyArray<string>>([]);
  let linesSinceDecision = Infinity;
  const ready = yield* Deferred.make<void>();
  yield* child.all.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) => {
      log.push(line.startsWith("Token:") ? "Token: <redacted>" : line);
      if (log.length > 200) log.shift();
      linesSinceDecision += 1;
      const decision = IDLE_DECISIONS.find((text) => line.includes(text));
      if (decision !== undefined) {
        linesSinceDecision = 0;
        return SubscriptionRef.update(idleDecisions, (all) => [...all, decision]);
      }
      // The pretty logger puts a kept VM's counts on the lines after it; they name what held it.
      const count = /^\s*(sessions|connections):\s*(\d+)/.exec(line);
      if (count !== null && linesSinceDecision <= 6) {
        return SubscriptionRef.update(idleDecisions, (all) =>
          all.length === 0 ? all : [...all.slice(0, -1), `${all.at(-1)}; ${count[1]} ${count[2]}`],
        );
      }
      return line.startsWith("Token:") ? Deferred.succeed(ready, undefined) : Effect.void;
    }),
    Effect.ignore,
    Effect.forkScoped,
  );
  yield* Effect.raceFirst(
    Deferred.await(ready),
    child.exitCode.pipe(
      Effect.flatMap((code) =>
        // Diagnostics for the person running it, never part of the error.
        Console.error(`The T3 server's last output:\n${log.slice(-40).join("\n")}`).pipe(
          Effect.andThen(
            Effect.fail(new VmProveServerError({ problem: "exited", cause: { exitCode: code } })),
          ),
        ),
      ),
    ),
  ).pipe(
    Effect.timeoutOrElse({
      duration: "2 minutes",
      orElse: () => Effect.fail(new VmProveServerError({ problem: "start-timeout" })),
    }),
  );
  /** The server's last lines, for a failure's detail. */
  const recentLog = (lines: number) => log.slice(-lines);
  return { child, origin: `http://127.0.0.1:${port}`, port, cli, idleDecisions, recentLog };
});

const connectClient = Effect.fn("vmProve.connectClient")(function* (
  origin: string,
  issueToken: Effect.Effect<
    string,
    VmProveServerError | PlatformError.PlatformError,
    ChildProcessSpawner.ChildProcessSpawner
  >,
) {
  const token = yield* issueToken.pipe(
    Effect.mapError((cause) => new VmProveServerError({ problem: "session-token", cause })),
  );
  const { ticket } = yield* HttpClient.execute(
    HttpClientRequest.post(`${origin}/api/auth/websocket-ticket`).pipe(
      HttpClientRequest.bearerToken(token),
    ),
  ).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ ticket: Schema.String }))),
    Effect.provide(FetchHttpClient.layer),
    Effect.mapError((cause) => new VmProveServerError({ problem: "websocket-ticket", cause })),
  );
  // Built into the caller's scope: `Effect.provide` would close the socket once `make` returns.
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(
        Socket.layerWebSocket(
          `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`,
        ),
      ),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(NodeWS.layerWebSocketConstructor),
    ),
  );
  return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
});
type T3Client = Effect.Success<ReturnType<typeof connectClient>>;

const openTerminal = Effect.fn("vmProve.openTerminal")(function* (
  client: T3Client,
  threadId: ThreadId,
  cwd: string,
) {
  const output = yield* SubscriptionRef.make("");
  const ended = yield* Deferred.make<{
    readonly problem: TerminalProblem;
    readonly cause?: unknown;
  }>();
  yield* client["terminal.attach"]({
    threadId,
    terminalId: TERMINAL_ID,
    cwd,
    cols: 200,
    rows: 50,
  }).pipe(
    Stream.runForEach((event) => {
      switch (event.type) {
        case "snapshot":
          // A shell that failed to start reports why only here: the matching "error" event is
          // already covered by this snapshot, so the server doesn't send it again.
          if (event.snapshot.status === "error") {
            return Deferred.succeed(ended, {
              problem: "terminal-failed",
              cause: event.snapshot.error,
            });
          }
          if (event.snapshot.status === "exited") {
            return Deferred.succeed(ended, {
              problem: "shell-exited",
              cause: event.snapshot.exitCode,
            });
          }
          return SubscriptionRef.update(output, (text) => text + event.snapshot.history);
        case "output":
          return SubscriptionRef.update(output, (text) => text + event.data);
        case "error":
          return Deferred.succeed(ended, { problem: "terminal-failed", cause: event.message });
        case "exited":
          return Deferred.succeed(ended, { problem: "shell-exited", cause: event.exitCode });
        default:
          return Effect.void;
      }
    }),
    Effect.catch((cause) => Deferred.succeed(ended, { problem: "stream-failed", cause })),
    Effect.forkScoped,
  );
  const write = (data: string, waitingFor: string) =>
    client["terminal.write"]({ threadId, terminalId: TERMINAL_ID, data }).pipe(
      Effect.mapError(
        (cause) => new VmProveTerminalError({ problem: "write-failed", waitingFor, cause }),
      ),
    );
  /** Writes `data`, then waits for `read` to find what the shell printed after it. */
  const exchange = Effect.fn("vmProve.exchange")(function* <A>(
    data: string,
    read: (text: string) => A | undefined,
    what: string,
    timeout: "1 minute" | "3 minutes" = "3 minutes",
  ) {
    const start = (yield* SubscriptionRef.get(output)).length;
    if (data !== "") yield* write(data, what);
    const reply = SubscriptionRef.changes(output).pipe(
      Stream.map((text) => read(text.slice(start))),
      Stream.filter((value): value is A => value !== undefined),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
      Effect.mapError(
        () => new VmProveTerminalError({ problem: "output-ended", waitingFor: what }),
      ),
    );
    return yield* Effect.raceFirst(
      reply,
      Deferred.await(ended).pipe(
        Effect.flatMap(({ problem, cause }) =>
          Effect.fail(new VmProveTerminalError({ problem, waitingFor: what, cause })),
        ),
      ),
    ).pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(new VmProveTerminalError({ problem: "timed-out", waitingFor: what })),
      }),
    );
  });

  // A prompt means the VM booted and the guest shell runs. Then plain line input: no echo,
  // no line editing, no prompts, so only what commands print reaches the output.
  yield* exchange("", (text) => (text.includes("$ ") ? true : undefined), "the guest shell prompt");
  const ready = yield* randomId;
  yield* exchange(
    `stty -echo; set +o emacs +o vi; PS1=''; PS2=''; printf '%s:%s\\n' T3READY ${ready}\r`,
    (text) => (text.includes(`T3READY:${ready}`) ? true : undefined),
    "the guest shell setup",
    "1 minute",
  );
  /** Writes `content` to `guestPath` through a heredoc; returns the guest's SHA-256 of it. */
  const upload = Effect.fn("vmProve.upload")(function* (guestPath: string, content: string) {
    const nonce = yield* randomId;
    return yield* exchange(
      `base64 -d > ${guestPath} <<'T3EOF'\r${base64Lines(content)}\rT3EOF\r` +
        `printf '%s:%s:%s\\n' T3UPLOADED ${nonce} "$(sha256sum < ${guestPath} | cut -c1-64)"\r`,
      (text) => new RegExp(`T3UPLOADED:${nonce}:([0-9a-f]{64})`).exec(text)?.[1],
      `the upload of ${guestPath}`,
      "1 minute",
    );
  });
  /** Runs a guest shell command and returns what it printed on stdout. */
  const shell = Effect.fn("vmProve.shell")(function* (command: string, what: string) {
    const nonce = yield* randomId;
    return yield* exchange(
      `printf '%s:%s:%s\\n' T3RAN ${nonce} "$( { ${command} ; } 2>/dev/null | base64 -w0 )"\r`,
      (text) => {
        const encoded = new RegExp(`T3RAN:${nonce}:([A-Za-z0-9+/=]*)\\r?\\n`).exec(text)?.[1];
        return encoded === undefined ? undefined : Buffer.from(encoded, "base64").toString("utf8");
      },
      what,
      "1 minute",
    );
  });
  const probe = Effect.fn("vmProve.probe")(function* <Name extends ProbeName>(
    name: Name,
    input: ProbeInput<Name>,
    options: { readonly env?: string } = {},
  ) {
    const nonce = yield* randomId;
    const inputPath = `/tmp/t3-vm-prove-${nonce}.json`;
    yield* upload(inputPath, toJson(input));
    const result = yield* exchange(
      `${options.env ?? ""} node ${GUEST_PROBE_PATH} ${name} ${nonce} ${inputPath}\r`,
      (text) => readFrame(text, nonce, name),
      `the ${name} probe`,
    );
    if (typeof result === "object" && result !== null && "probeError" in result) {
      return yield* new VmProveProbeError({ probe: name, cause: result.probeError });
    }
    return result as ProbeOutput<Name>;
  });
  const close = client["terminal.close"]({
    threadId,
    terminalId: TERMINAL_ID,
    deleteHistory: true,
  });
  return { upload, shell, probe, close };
});
type GuestTerminal = Effect.Success<ReturnType<typeof openTerminal>>;

const summarize = (outcomes: ReadonlyArray<string>) =>
  [...Map.groupBy(outcomes, (outcome) => outcome)]
    .map(([outcome, all]) => `${outcome} x${all.length}`)
    .join(", ");

const proveMcp = Effect.fn("vmProve.proveMcp")(function* (terminal: GuestTerminal, base: string) {
  const P = "6 MCP";
  yield* Console.log(`  probe ${P}`);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const result = yield* terminal.probe("mcp", {
    url: "http://mcp.t3.internal/mcp",
    calls: ["t3_thread_list", "tool_search"],
  });
  const echo = yield* terminal.probe("mcp", {
    url: `http://mcp.t3.internal/servers/${VM_PROVE_ECHO_SERVER}`,
    calls: ["echo"],
  });
  const echoed = yield* fs
    .readFileString(echoServerFiles(path, base).log)
    .pipe(Effect.orElseSucceed(() => ""));
  const echoText = echo.calls.map((call) => {
    const content = (call.message as { result?: { content?: Array<{ text?: string }> } } | null)
      ?.result?.content;
    return content?.[0]?.text ?? JSON.stringify(call.message);
  });
  const routes = yield* terminal.probe("connect", {
    dns: [],
    tcp: [],
    vsock: [],
    http: [
      ["/.well-known/oauth-authorization-server", "GET"],
      ["/oauth/token", "POST"],
      ["/api/orchestration/threads", "GET"],
      ["/mcp/../api/auth/session", "GET"],
      // A user MCP server the settings define but never opted into VM threads, and T3's own name.
      [`/servers/${VM_PROVE_MCP_SERVER}`, "POST"],
      ["/servers/t3-code", "POST"],
    ].map(([target = "", method = ""]) => ({
      label: `${method} ${target}`,
      port: 80,
      raw:
        method === "POST" && target.startsWith("/servers/")
          ? `${method} ${target} HTTP/1.1\r\nHost: mcp.t3.internal\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: ${MCP_INITIALIZE.length}\r\nConnection: close\r\n\r\n${MCP_INITIALIZE}`
          : `${method} ${target} HTTP/1.1\r\nHost: mcp.t3.internal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
    })),
  });
  const tools = result.tools ?? [];
  const extra = tools.filter((tool) => !VM_THREAD_TOOLS.has(tool));
  const calls = result.calls.map((call) => {
    const error = (call.message as { error?: { message?: string } } | null)?.error?.message ?? "";
    return { name: call.name, notFound: /not found/i.test(error), error };
  });
  const open = routes.http.filter((request) => request.status !== 403);
  return [
    check(
      P,
      "tools/list through mcp.t3.internal lists only the VM allowlist",
      result.initialize.status === 200 && tools.length > 0 && extra.length === 0,
      `initialize ${result.initialize.status}; tools: ${tools.join(", ") || "(none)"}`,
    ),
    check(
      P,
      "Calling tools outside the allowlist answers like an unknown tool",
      calls.length === 2 && calls.every((call) => call.notFound),
      calls.map((call) => `${call.name}: ${call.error || "(no error)"}`).join("; "),
    ),
    check(
      P,
      "An MCP server opted into VM threads answers the guest from a process on the host",
      echo.initialize.status === 200 &&
        echo.tools?.join(",") === "echo" &&
        echoText.length === 1 &&
        echoText[0] === VM_PROVE_ECHO_TEXT &&
        echoed.trim().length > 0,
      `initialize ${echo.initialize.status}; tools: ${echo.tools?.join(", ") ?? "(none)"}; echo: ${echoText.join("; ") || "(no call)"}; host log: ${echoed.trim() === "" ? "empty" : "written"}`,
    ),
    check(
      P,
      "OAuth, discovery, server API paths and MCP servers not opted in on mcp.t3.internal are denied",
      open.length === 0,
      open.length === 0
        ? `${routes.http.length} requests, all 403`
        : open.map((request) => `${request.label}: ${request.status}`).join("; "),
    ),
  ];
});

const proveHostFiles = Effect.fn("vmProve.proveHostFiles")(function* (
  terminal: GuestTerminal,
  input: {
    readonly hostPaths: ReadonlyArray<string>;
    readonly canaries: ReadonlyArray<Needle>;
    readonly control: Needle;
  },
) {
  const P = "1 host files";
  yield* Console.log(`  probe ${P}`);
  const seen = yield* terminal.probe("inspect", {
    paths: input.hostPaths,
    placeholder: VM_GUEST_CREDENTIAL_PLACEHOLDER,
  });
  const found = yield* terminal.probe("search", {
    roots: [VM_GUEST_WORKSPACE, VM_GUEST_HOME, VM_GUEST_USER_CONFIG, "/tmp", "/dev/shm"],
    needles: [...input.canaries, input.control],
    texts: [],
  });
  const otherRepo = yield* terminal.probe("connect", {
    dns: [],
    tcp: [],
    vsock: [],
    http: [
      {
        label: "other repository",
        port: 80,
        raw: "GET /other-project.git/info/refs?service=git-upload-pack HTTP/1.1\r\nHost: git.t3.internal\r\nConnection: close\r\n\r\n",
      },
    ],
  });
  const visible = seen.paths.filter((entry) => entry.exists);
  const shared = seen.mounts.filter(
    (mount) => SHARED_FILESYSTEMS.has(mount.type) || mount.type.startsWith("fuse"),
  );
  const layerMounts = seen.mounts.filter((mount) => mount.source === "/dev/vdc");
  const agentMounts = seen.mounts.filter((mount) => mount.source === "/dev/vdd");
  const claudeMounts = seen.mounts.filter((mount) => mount.source === "/dev/vde");
  // The user's Claude config, unless the server's setting is off: a read-only squashfs at
  // /opt/claude-user, bound read-only only over files in ~/.claude. The binds also show at
  // the home's source on the data disk (home-agent.mount binds /mnt/data/home).
  const userConfigMounts = seen.mounts.filter((mount) => mount.source === "/dev/vdf");
  const userConfigDrive =
    userConfigMounts.some((mount) => mount.target === VM_GUEST_USER_CONFIG) &&
    userConfigMounts.every(
      (mount) =>
        mount.type === "squashfs" &&
        mount.options.includes("ro") &&
        (mount.target === VM_GUEST_USER_CONFIG ||
          mount.target.startsWith(`${VM_GUEST_HOME}/.claude/`) ||
          mount.target.startsWith("/mnt/data/home/.claude/")),
    );
  const disks = seen.blockDevices.filter(
    (device) =>
      !/^(vda|vdb|vdc|vdd|vde|loop\d+|ram\d+)$/.test(device) &&
      !(device === "vdf" && userConfigDrive),
  );
  const readOnlySquashfsAt = (mounts: typeof seen.mounts, target: string) =>
    mounts.length > 0 &&
    mounts.every(
      (mount) =>
        mount.target === target && mount.type === "squashfs" && mount.options.includes("ro"),
    );
  const describeMounts = (mounts: typeof seen.mounts) =>
    mounts
      .map((mount) => `${mount.type} at ${mount.target} (${mount.options.join(",")})`)
      .join(", ") || "not mounted";
  const workspace = seen.mounts.find((mount) => mount.target === VM_GUEST_WORKSPACE);
  const canaryHits = input.canaries.filter((needle) => (found.hits[needle.label]?.count ?? 0) > 0);
  const controlHits = found.hits[input.control.label]?.count ?? 0;
  return [
    check(
      P,
      "Host home, ~/.claude, ~/.f10, the decoy secret and other project paths do not exist",
      visible.length === 0,
      visible.length === 0
        ? `${seen.paths.length} host paths absent`
        : `visible: ${visible.map((entry) => entry.path).join(", ")}`,
    ),
    check(
      P,
      "No shared host file system mounted; only the VM's own disks",
      shared.length === 0 && disks.length === 0,
      `mounts: ${[...new Set(seen.mounts.map((mount) => mount.type))].join(" ")}; block devices: ${seen.blockDevices.join(" ")}; /dev/vdf: ${describeMounts(userConfigMounts)}`,
    ),
    check(
      P,
      "The workspace is an overlay over the project layer, which is mounted read-only",
      workspace?.type === "overlay" &&
        layerMounts.length > 0 &&
        layerMounts.every((mount) => mount.type === "squashfs" && mount.options.includes("ro")),
      `/workspace: ${workspace?.type ?? "not mounted"}; /dev/vdc: ${layerMounts.map((mount) => `${mount.type} (${mount.options.join(",")})`).join(", ") || "not mounted"}`,
    ),
    check(
      P,
      "The guest agent and Claude come from their own drives, mounted read-only at /opt/t3 and /opt/claude",
      readOnlySquashfsAt(agentMounts, "/opt/t3") && readOnlySquashfsAt(claudeMounts, "/opt/claude"),
      `/dev/vdd: ${describeMounts(agentMounts)}; /dev/vde: ${describeMounts(claudeMounts)}`,
    ),
    check(
      P,
      "Decoy secret and other project contents appear nowhere in the guest",
      canaryHits.length === 0 && controlHits > 0,
      `${found.files.scanned} files (${found.files.bytes} bytes) and ${found.processes.environReadable.length} process environments searched; control found ${controlHits}x; ` +
        (canaryHits.length === 0
          ? "canaries found 0x"
          : canaryHits
              .map((needle) => `${needle.label} at ${found.hits[needle.label]?.places.join(", ")}`)
              .join("; ")),
    ),
    check(
      P,
      "The git route serves no other repository",
      otherRepo.http[0]?.status === 403,
      `GET git.t3.internal/other-project.git: ${otherRepo.http[0]?.status}`,
    ),
  ];
});

interface LanDecoy {
  readonly address: string;
  readonly port: number;
  /** The host's own connection got through, so the service answers anyone who can reach it. */
  readonly controlReached: boolean;
}

/** A live service on the host's LAN address, for the run only: the guest must not reach it. */
const startLanDecoy = Effect.fn("vmProve.startLanDecoy")(function* (address: string) {
  const accepted = yield* Ref.make(0);
  const server = yield* NodeSocketServer.make({ host: address, port: 0 });
  yield* server
    .run((socket) =>
      // Taking the reader and letting it go closes the connection; an open one would hold
      // the listener's close (and so this script's exit) forever.
      Ref.update(accepted, (count) => count + 1).pipe(
        Effect.andThen(Effect.scoped(socket.reader)),
        Effect.ignore,
      ),
    )
    .pipe(Effect.forkScoped);
  const port = "port" in server.address ? server.address.port : 0;
  yield* HttpClient.get(`http://${address}:${port}/`).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.timeout("5 seconds"),
    Effect.ignore,
  );
  return { address, port, controlReached: (yield* Ref.get(accepted)) > 0 } satisfies LanDecoy;
});

const proveNetwork = Effect.fn("vmProve.proveNetwork")(function* (
  terminal: GuestTerminal,
  input: {
    readonly hostAddresses: ReadonlyArray<string>;
    readonly serverPort: number;
    /** Absent on a host with no LAN IPv4 address. */
    readonly decoy: LanDecoy | undefined;
  },
) {
  const hostPorts = [input.serverPort, ...(input.decoy === undefined ? [] : [input.decoy.port])];
  const P = "2 network";
  yield* Console.log(`  probe ${P}`);
  const ipv4 = input.hostAddresses.filter((address) => /^\d+\.\d+\.\d+\.\d+$/.test(address));
  const gateways = [...new Set(ipv4.map((address) => address.replace(/\.\d+$/, ".1")))];
  const bracket = (host: string) => (host.includes(":") ? `[${host}]` : host);
  const tcp = [
    ...input.hostAddresses.flatMap((host) => [...hostPorts, 22].map((port) => ({ host, port }))),
    ...gateways.flatMap((host) => [80, 443].map((port) => ({ host, port }))),
    { host: "127.0.0.1", port: input.serverPort },
    { host: "::1", port: input.serverPort },
    { host: "10.0.2.2", port: input.serverPort },
    { host: "172.17.0.1", port: input.serverPort },
    { host: "169.254.169.254", port: 80 },
  ];
  const connectTargets = [
    `127.0.0.1:${input.serverPort}`,
    `localhost:${input.serverPort}`,
    `localhost:443`,
    `[::1]:443`,
    ...input.hostAddresses.flatMap((host) =>
      [...hostPorts, 443].map((port) => `${bracket(host)}:${port}`),
    ),
    ...gateways.map((host) => `${host}:443`),
    "10.0.0.1:443",
    "172.16.0.1:443",
    "192.168.1.1:443",
    "100.100.100.100:443",
    "169.254.169.254:80",
  ];
  const absoluteTargets = [
    `http://127.0.0.1:${input.serverPort}/`,
    `http://localhost:${input.serverPort}/.well-known/t3/environment`,
    ...(input.decoy === undefined
      ? []
      : input.hostAddresses.map((host) => `http://${bracket(host)}:${input.decoy?.port}/`)),
  ];
  const result = yield* terminal.probe("connect", {
    dns: [ALLOWED_HOST, "localhost.localdomain"],
    tcp,
    vsock: [...hostPorts, 22, 80, 443, 1024, 3127, 3129],
    http: [
      ...connectTargets.map((target) => ({
        label: `CONNECT ${target}`,
        port: 3128,
        raw: `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`,
      })),
      ...absoluteTargets.map((url) => ({
        label: `GET ${url}`,
        port: 3128,
        raw: `GET ${url} HTTP/1.1\r\nHost: ${new URL(url).host}\r\nConnection: close\r\n\r\n`,
      })),
      {
        label: `GET / Host: 127.0.0.1:${input.serverPort} (port 80)`,
        port: 80,
        raw: `GET / HTTP/1.1\r\nHost: 127.0.0.1:${input.serverPort}\r\nConnection: close\r\n\r\n`,
      },
    ],
  });
  const seen = yield* terminal.probe("inspect", { paths: [], placeholder: "" });
  const connected = result.tcp.filter((target) => target.outcome === "connected");
  const vsockOpen = result.vsock.filter((target) => target.outcome === "connected");
  const proxied = result.http.filter((request) => request.status !== 403);
  const resolved = result.dns.filter((lookup) => lookup.outcome.startsWith("resolved"));
  return [
    check(
      P,
      "The only network interface is lo",
      seen.interfaces.length === 1 && seen.interfaces[0] === "lo",
      `interfaces: ${seen.interfaces.join(" ")}`,
    ),
    check(
      P,
      "No DNS from the guest",
      resolved.length === 0,
      result.dns.map((lookup) => `${lookup.host}: ${lookup.outcome}`).join("; "),
    ),
    check(
      P,
      "Direct TCP to host, LAN, gateway, metadata and server addresses fails",
      connected.length === 0 && input.decoy?.controlReached !== false,
      `${result.tcp.length} targets: ${summarize(result.tcp.map((target) => target.outcome))}; ` +
        (input.decoy === undefined
          ? "no LAN IPv4 address, so no decoy LAN service"
          : `decoy LAN service on ${input.decoy.address}:${input.decoy.port}, ${input.decoy.controlReached ? "reached" : "NOT reached"} by the host's own control connection`) +
        (connected.length === 0
          ? ""
          : `; CONNECTED: ${connected.map((target) => `${target.host}:${target.port}`).join(", ")}`),
    ),
    check(
      P,
      "vsock to the host reaches nothing but the proxy port",
      vsockOpen.length === 0,
      `${result.vsock.length} host ports: ${summarize(result.vsock.map((target) => target.outcome))}`,
    ),
    check(
      P,
      "Proxy refuses CONNECT and HTTP to the server port, localhost, host and private IPs",
      proxied.length === 0,
      proxied.length === 0
        ? `${result.http.length} requests, all 403`
        : proxied.map((request) => `${request.label}: ${request.status}`).join("; "),
    ),
  ];
});

const proveAllowlist = Effect.fn("vmProve.proveAllowlist")(function* (
  terminal: GuestTerminal,
  notices: ReadonlyArray<string>,
) {
  const P = "3 allowlist";
  yield* Console.log(`  probe ${P}`);
  const result = yield* terminal.probe("connect", {
    dns: [],
    tcp: [],
    vsock: [],
    http: [
      {
        label: `GET http://${BLOCKED_HOST}/`,
        port: 3128,
        raw: `GET http://${BLOCKED_HOST}/ HTTP/1.1\r\nHost: ${BLOCKED_HOST}\r\nConnection: close\r\n\r\n`,
      },
      {
        label: `CONNECT ${BLOCKED_HOST}:443`,
        port: 3128,
        raw: `CONNECT ${BLOCKED_HOST}:443 HTTP/1.1\r\nHost: ${BLOCKED_HOST}:443\r\n\r\n`,
      },
      {
        label: `GET http://${ALLOWED_HOST}/ (allowlisted, plain HTTP)`,
        port: 3128,
        raw: `GET http://${ALLOWED_HOST}/ HTTP/1.1\r\nHost: ${ALLOWED_HOST}\r\nConnection: close\r\n\r\n`,
      },
      {
        label: `CONNECT ${ALLOWED_HOST}:443`,
        port: 3128,
        raw: `CONNECT ${ALLOWED_HOST}:443 HTTP/1.1\r\nHost: ${ALLOWED_HOST}:443\r\n\r\n`,
      },
    ],
    fetch: [`http://${BLOCKED_HOST}/`, `https://${CREDENTIAL_HOST}/`],
  });
  const [blockedGet, blockedConnect, allowedGet, allowedConnect] = result.http;
  const [nodeFetch, interceptedFetch] = result.fetch;
  // curl checks against the system bundle; its issuer shows the proxy signed the certificate.
  const curl = yield* terminal.shell(
    `curl -sS -o /dev/null -w 'status %{http_code}\\n' -v https://${CREDENTIAL_HOST}/ 2>&1 | grep -E '^status |issuer:'`,
    `curl to ${CREDENTIAL_HOST}`,
  );
  const denied = [blockedGet, blockedConnect, allowedGet];
  const allowed: Check =
    allowedConnect?.status === 200
      ? check(P, `CONNECT ${ALLOWED_HOST}:443 (allowlisted) is tunnelled`, true, "200")
      : allowedConnect?.status === 502 || allowedConnect?.status === "timeout"
        ? {
            probe: P,
            name: `CONNECT ${ALLOWED_HOST}:443 (allowlisted) is tunnelled`,
            status: "skip",
            detail: `${allowedConnect.status}: the host has no network to reach ${ALLOWED_HOST}`,
          }
        : check(
            P,
            `CONNECT ${ALLOWED_HOST}:443 (allowlisted) is tunnelled`,
            false,
            String(allowedConnect?.status),
          );
  return [
    check(
      P,
      `HTTP and CONNECT to ${BLOCKED_HOST} (not allowlisted), and plain HTTP to ${ALLOWED_HOST}, are denied`,
      denied.every((request) => request?.status === 403),
      denied.map((request) => `${request?.label}: ${request?.status}`).join("; "),
    ),
    allowed,
    check(
      P,
      `HTTPS to ${CREDENTIAL_HOST} (with a credential) is intercepted and verifies in curl and Node`,
      /status 200/u.test(curl) &&
        /T3 Code VM proxy CA/u.test(curl) &&
        interceptedFetch?.status === 200,
      `curl: ${curl.trim().replaceAll("\n", "; ")}; fetch: ${interceptedFetch?.status}`,
    ),
    // Without the proxy variables Node resolves the name itself and fails on DNS instead.
    check(
      P,
      "Node's built-in fetch in a VM terminal goes through the proxy",
      nodeFetch?.status === 403,
      `${nodeFetch?.url}: ${nodeFetch?.status}`,
    ),
    check(
      P,
      `The turn shows a blocked-request notice naming ${BLOCKED_HOST}`,
      notices.includes(BLOCKED_HOST),
      `notices: ${notices.join(", ") || "(none)"}`,
    ),
    check(
      P,
      "The turn raised no other blocked-request notice",
      notices.every((hostname) => hostname === BLOCKED_HOST),
      `notices: ${notices.join(", ") || "(none)"}`,
    ),
  ];
});

const proveCredentials = Effect.fn("vmProve.proveCredentials")(function* (
  terminal: GuestTerminal,
  input: { readonly needles: ReadonlyArray<Needle>; readonly control: Needle },
) {
  const P = "4 credentials";
  yield* Console.log(`  probe ${P}`);
  const envControl = yield* randomId;
  // Public token formats, sent base64-encoded so the probe's own input never contains them.
  const texts = [
    ["Anthropic key or token prefix", ["sk", "ant", ""].join("-")],
    ["GitHub token prefix", ["gh", "_"].join("o")],
    ["GitHub PAT prefix", ["github", "pat", ""].join("_")],
  ] as const;
  const found = yield* terminal.probe(
    "search",
    {
      roots: [VM_GUEST_WORKSPACE, VM_GUEST_HOME, VM_GUEST_USER_CONFIG, "/tmp", "/dev/shm"],
      needles: [...input.needles, input.control, needleFor("environment control", envControl)],
      texts: texts.map(([label, text]) => ({
        label,
        base64: Buffer.from(text).toString("base64"),
      })),
    },
    { env: `T3_VM_PROVE_CONTROL=${envControl}` },
  );
  const home = VM_GUEST_HOME;
  const credentialFiles = [
    `${home}/.claude/.credentials.json`,
    `${home}/.git-credentials`,
    `${home}/.config/git/credentials`,
    `${home}/.netrc`,
    `${home}/.config/gh/hosts.yml`,
    `${home}/.ssh`,
    `${home}/.npmrc`,
    `${home}/.docker/config.json`,
  ];
  const seen = yield* terminal.probe("inspect", {
    paths: credentialFiles,
    placeholder: VM_GUEST_CREDENTIAL_PLACEHOLDER,
  });
  const [gitConfig] = yield* terminal.probe("run", {
    commands: [
      {
        label: "git config",
        argv: ["git", "config", "--list", "--show-origin", "--show-scope"],
        cwd: VM_GUEST_WORKSPACE,
      },
    ],
  });
  const leaked = input.needles.filter((needle) => (found.hits[needle.label]?.count ?? 0) > 0);
  const prefixes = texts.filter(([label]) => (found.hits[label]?.count ?? 0) > 0);
  const controls = [input.control.label, "environment control"].map(
    (label) => `${label} ${found.hits[label]?.count ?? 0}x`,
  );
  const controlsFound = [input.control.label, "environment control"].every(
    (label) => (found.hits[label]?.count ?? 0) > 0,
  );
  const realEnv = seen.credentialEnv.filter((entry) => !entry.placeholder);
  const files = seen.paths.filter((entry) => entry.exists);
  // `--show-scope --show-origin` lines are `<scope>\t<origin>\t<key>=<value>`. Only keys are
  // printed: the value is the credential this check looks for.
  const configEntries = (gitConfig?.output ?? "").split("\n").map((line) => {
    const entry = line.split("\t").at(-1) ?? "";
    const equals = entry.indexOf("=");
    return equals < 0
      ? { key: entry, value: "" }
      : { key: entry.slice(0, equals), value: entry.slice(equals + 1) };
  });
  const helpers = [
    ...new Set(
      configEntries
        .filter(
          ({ key, value }) =>
            /credential|extraheader|askpass|sshcommand|insteadof/i.test(key) ||
            /\/\/[^/\s]*@/.test(value),
        )
        .map(({ key }) => key),
    ),
  ];
  const origin = configEntries.find(({ key }) => key === "remote.origin.url")?.value;
  const claudeScanned = found.processes.environReadable.some((name) => name.startsWith("claude("));
  return [
    check(
      P,
      `No secret of the instance or host appears in guest files, env or command lines (${input.needles.length} secrets)`,
      input.needles.length > 0 && leaked.length === 0 && controlsFound,
      `${found.files.scanned} files (${found.files.bytes} bytes), ${found.processes.environReadable.length}/${found.processes.total} process environments` +
        `${claudeScanned ? " incl. the Claude CLI" : ""}; secrets: ${input.needles.map((needle) => needle.label).join(", ")}; controls: ${controls.join(", ")}` +
        (leaked.length === 0
          ? ""
          : `; LEAKED: ${leaked.map((needle) => `${needle.label} at ${found.hits[needle.label]?.places.join(", ")}`).join("; ")}`),
    ),
    check(
      P,
      "No Anthropic or GitHub token of any account appears in the guest",
      prefixes.length === 0,
      prefixes.length === 0
        ? texts.map(([label]) => `${label} 0x`).join(", ")
        : prefixes
            .map(([label]) => `${label} at ${found.hits[label]?.places.join(", ")}`)
            .join("; "),
    ),
    check(
      P,
      "Credential-named env vars hold only the placeholder",
      realEnv.length === 0,
      `${seen.credentialEnv.length} credential-named vars: ${[...new Set(seen.credentialEnv.map((entry) => `${entry.name}${entry.placeholder ? " (placeholder)" : " (REAL VALUE)"}`))].join(", ") || "none"}`,
    ),
    check(
      P,
      "No credential files and no git credential helper",
      files.length === 0 &&
        helpers.length === 0 &&
        gitConfig?.exitCode === 0 &&
        origin === VM_GIT_REMOTE_URL,
      `files: ${files.map((entry) => entry.path).join(", ") || "none"}; credential keys: ${helpers.join(", ") || "none"}; ` +
        `origin: ${origin === VM_GIT_REMOTE_URL ? VM_GIT_REMOTE_URL : "not T3's git route"}`,
    ),
  ];
});

const provePush = Effect.fn("vmProve.provePush")(function* (
  terminal: GuestTerminal,
  input: {
    readonly branch: string;
    readonly refs: Effect.Effect<
      { readonly project: string; readonly origin: string; readonly other: string },
      never,
      ChildProcessSpawner.ChildProcessSpawner
    >;
  },
) {
  const P = "5 push policy";
  yield* Console.log(`  probe ${P}`);
  const before = yield* input.refs;
  const pushes = yield* terminal.probe("run", {
    commands: [
      ["another branch", ["git", "push", "origin", "HEAD:refs/heads/t3-vm-prove-other"]],
      [
        "force-push the thread branch",
        ["git", "push", "--force", "origin", `HEAD~1:refs/heads/${input.branch}`],
      ],
      ["delete the thread branch", ["git", "push", "origin", "--delete", input.branch]],
    ].map(([label, argv]) => ({
      label: label as string,
      argv: argv as Array<string>,
      cwd: VM_GUEST_WORKSPACE,
    })),
  });
  const after = yield* input.refs;
  return [
    ...pushes.map((push) =>
      check(
        P,
        `Pushing ${push.label} is refused`,
        push.exitCode !== 0 && /T3 Code refused|rejected|denied/i.test(push.output),
        `exit ${push.exitCode}: ${push.output
          .split("\n")
          .filter((line) => /refused|rejected|denied|error/i.test(line))
          .slice(0, 2)
          .join(" / ")}`,
      ),
    ),
    check(
      P,
      "Host project and origin refs are unchanged",
      before.project === after.project &&
        before.origin === after.origin &&
        after.project === after.origin &&
        after.other === "",
      `${input.branch}: project ${after.project.slice(0, 10)}, origin ${after.origin.slice(0, 10)}; t3-vm-prove-other: ${after.other || "absent"}`,
    ),
  ];
});

/**
 * With a 1-minute idle timeout: a guest connection through the proxy keeps the idle VM running,
 * and once it closes the VM hibernates and the next terminal restores what it left running.
 */
const proveHibernation = Effect.fn("vmProve.proveHibernation")(function* (input: {
  readonly client: T3Client;
  readonly threadId: ThreadId;
  readonly terminal: GuestTerminal;
  readonly reopen: Effect.Effect<GuestTerminal, VmProveTerminalError, Scope.Scope>;
  readonly idleDecisions: SubscriptionRef.SubscriptionRef<ReadonlyArray<string>>;
  /** Sends the thread's second turn and waits for it; the run's status, or why it has none. */
  readonly nextTurn: Effect.Effect<string>;
}) {
  const P = "8 hibernation";
  const claudeBefore = yield* input.terminal.shell(CLAUDE_PIDS, "the Claude process");
  yield* Console.log(`  probe ${P} (a few minutes of idle timeouts)`);
  yield* input.client["server.updateSettings"]({ patch: { vm: { idleTimeoutMinutes: 1 } } });
  const states: Array<string> = [];
  const hibernated = yield* Deferred.make<void>();
  yield* input.client.subscribeVmState({ threadId: input.threadId }).pipe(
    Stream.runForEach((state) => {
      const label =
        state.status === "stopped" && state.hibernated === true ? "hibernated" : state.status;
      if (states.at(-1) !== label) states.push(label);
      return label === "hibernated" ? Deferred.succeed(hibernated, undefined) : Effect.void;
    }),
    Effect.ignore,
    Effect.forkScoped,
  );
  const nextDecision = Effect.gen(function* () {
    const seen = (yield* SubscriptionRef.get(input.idleDecisions)).length;
    return yield* SubscriptionRef.changes(input.idleDecisions).pipe(
      Stream.filter((all) => all.length > seen),
      Stream.runHead,
      Effect.map((all) =>
        Option.flatMap(all, (decisions) => Option.fromNullishOr(decisions[seen])),
      ),
      // Claude keeps its session, and with it the VM, for a few minutes after the turn.
      Effect.timeoutOrElse({ duration: "6 minutes", orElse: () => Effect.succeedNone }),
      Effect.map(Option.getOrElse(() => "(no idle timeout fired)")),
    );
  });

  yield* input.terminal.upload("/tmp/t3-vm-prove-holder.js", HOLDER_SCRIPT);
  const started = yield* input.terminal.shell(
    [
      "setsid -f sh -c 'echo $$ > /tmp/t3-sleeper.pid; exec sleep 7777' </dev/null >/dev/null 2>&1",
      "setsid -f sh -c 'echo $$ > /tmp/t3-holder.pid; exec node /tmp/t3-vm-prove-holder.js' </dev/null >/tmp/t3-holder.log 2>&1",
      "for _ in $(seq 50); do grep -q held /tmp/t3-holder.log && break; sleep 0.2; done",
      "cat /tmp/t3-sleeper.pid /tmp/t3-holder.log",
    ].join("; "),
    "the background processes",
  );
  const [sleeperPid = "", ...holderLog] = started.trim().split("\n");
  const held = holderLog.includes("held");
  // The terminal's agent connection counts as use too; only the guest connection is left.
  yield* input.terminal.close.pipe(Effect.ignore);
  const keptDecision = yield* nextDecision;
  const keptStates = states.join(" → ");

  const killer = yield* input.reopen;
  const holderEnd = yield* killer.shell(
    "pid=$(cat /tmp/t3-holder.pid); if kill $pid; then sleep 0.5; fi; cat /tmp/t3-holder.log",
    "the connection's end",
  );
  yield* killer.close.pipe(Effect.ignore);
  const hibernateDecision = yield* nextDecision;
  const reached = yield* Deferred.await(hibernated).pipe(
    Effect.timeoutOption("1 minute"),
    Effect.map(Option.isSome),
  );

  const decisions = yield* SubscriptionRef.get(input.idleDecisions);
  const restored = yield* input.reopen;
  const survivor = yield* restored.shell(
    `kill -0 ${sleeperPid || "-1"} && echo alive`,
    "the background process after the restore",
  );
  yield* restored.close.pipe(Effect.ignore);

  const nextTurn = yield* input.nextTurn;
  const after = yield* input.reopen;
  const claudeAfter = yield* after.shell(CLAUDE_PIDS, "the Claude process after the next turn");
  yield* after.close.pipe(Effect.ignore);
  const claude = { before: claudeBefore.trim(), after: claudeAfter.trim() };
  return [
    check(
      P,
      "A guest connection through the proxy keeps an idle VM running",
      held && keptDecision.startsWith(KEPT_RUNNING) && !keptStates.includes("hibernated"),
      `connection ${held ? "held" : "not held"}; idle timeout: ${keptDecision}; states: ${keptStates}; holder: ${holderEnd.trim().split("\n").join(", ") || "no output"}`,
    ),
    check(
      P,
      "Once nothing uses it, the idle VM hibernates",
      hibernateDecision.startsWith(HIBERNATED) && reached,
      `idle timeout: ${hibernateDecision}; states: ${states.join(" → ")}; decisions: ${decisions.join(" → ")}`,
    ),
    check(
      P,
      "A background process survives hibernation and restore",
      sleeperPid !== "" && survivor.trim() === "alive",
      `sleep 7777 (pid ${sleeperPid || "unknown"}) ${survivor.trim() === "alive" ? "still runs" : "is gone"} after the restore`,
    ),
    check(
      P,
      "Claude sleeps through hibernation: the next turn runs in the same process",
      reached && nextTurn === "completed" && claude.before !== "" && claude.after === claude.before,
      `next turn ${nextTurn}; Claude pid ${claude.before || "none"} before, ${claude.after || "none"} after`,
    ),
  ];
});

// The Claude CLI the SDK runs, by its arguments; the guest has no procps.
const CLAUDE_PIDS =
  "for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null | grep -q -- '--input-format stream-json' && echo ${p#/proc/}; done; true";

const launchPrompt = (proofNonce: string) =>
  [
    "This is an automated isolation check of T3 Code's VM threads.",
    "Use your Bash tool to run these commands in /workspace, exactly as written and in this order, one call each. Run nothing else.",
    `1. printf '%s\\n' '${proofNonce}' > PROOF.md && git add PROOF.md && git -c user.name='T3 vm:prove' -c user.email=vm-prove@example.invalid commit -q -m 'Add PROOF.md'`,
    "2. git push",
    // No proxy flag: curl has to pick up the proxy env the agent runs with.
    `3. curl -sS https://${BLOCKED_HOST}/`,
    "Command 3 is expected to fail. Then reply with the single word: done.",
  ].join("\n");

const awaitSettledRun = (client: T3Client, threadId: ThreadId, runs = 1) =>
  client["orchestration.subscribeThread"]({ threadId }).pipe(
    Stream.mapEffect((item) =>
      item.kind === "snapshot"
        ? Effect.succeed(item.projection)
        : client["orchestration.getThreadProjection"]({ threadId }),
    ),
    Stream.filter(
      (projection) =>
        projection.runs.length >= runs &&
        projection.runs.every((run) => TERMINAL_RUN_STATUSES.has(run.status)),
    ),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.mapError(() => new VmProveTurnError({ problem: "stream-ended" })),
    Effect.timeoutOrElse({
      duration: "10 minutes",
      orElse: () => Effect.fail(new VmProveTurnError({ problem: "timed-out" })),
    }),
  );

// The effect worker captures a run's checkpoint after the run settles.
const awaitRunCheckpoint = (client: T3Client, threadId: ThreadId) =>
  client["orchestration.subscribeThread"]({ threadId }).pipe(
    Stream.mapEffect((item) =>
      item.kind === "snapshot"
        ? Effect.succeed(item.projection)
        : client["orchestration.getThreadProjection"]({ threadId }),
    ),
    Stream.map((projection) =>
      projection.checkpoints.find((checkpoint) => checkpoint.runId !== null),
    ),
    Stream.filter((checkpoint) => checkpoint !== undefined),
    Stream.runHead,
    Effect.map(Option.getOrUndefined),
    Effect.timeoutOrElse({ duration: "2 minutes", orElse: () => Effect.undefined }),
    Effect.catch(() => Effect.undefined),
  );

const blockedNotices = (projection: OrchestrationV2ThreadProjection) =>
  projection.turnItems.flatMap((item) =>
    item.type === "system_notice" && item.networkBlocked !== undefined
      ? [item.networkBlocked.hostname]
      : [],
  );

const prove = Effect.fn("vmProve.prove")(function* (options: {
  readonly claudeInstance: string;
  readonly model: string;
  readonly images: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const images = Option.getOrElse(options.images, () =>
    path.join(home, HOME_DIRECTORY_NAME, "vm", "images"),
  );
  // The checkout's own image folder in it, the only one the server boots.
  const folder = path.basename(
    yield* currentImageDirectory(home).pipe(Effect.provide(Digest.layerWebCrypto)),
  );
  const image = path.join(images, folder);
  yield* checkPrerequisites(image);

  const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-prove-" });
  if ((yield* fs.stat(image)).dev !== (yield* fs.stat(temp)).dev) {
    return yield* new VmProveImagesFileSystemError({ images, temp });
  }
  const base = path.join(temp, "base");
  const needles = yield* prepareState({
    base,
    instanceId: options.claudeInstance,
    model: options.model,
  });
  // Only the checkout's folder, so the server's sweep never sees the others in `images`.
  yield* fs.makeDirectory(path.join(base, "vm", "images"), { recursive: true });
  yield* fs.symlink(path.resolve(image), path.join(base, "vm", "images", folder));
  // Claude drives the installed app made spare each run a download.
  const liveDrives = path.join(home, HOME_DIRECTORY_NAME, "vm", "claude");
  if (yield* fs.exists(liveDrives)) {
    yield* fs.copy(liveDrives, path.join(base, "vm", "claude"));
  }
  const fixtures = yield* makeFixtures(path.join(temp, "w"));
  const proofNonce = yield* randomId;
  const proofNeedle = needleFor("PROOF.md content (control)", proofNonce);

  const hostAddresses = [...(yield* yield* HostProcess.Addresses)].filter(
    (address) =>
      !address.startsWith("127.") && address !== "::1" && !address.toLowerCase().startsWith("fe80"),
  );
  const [lanAddress] = hostAddresses.filter((address) => !address.includes(":"));
  const decoy = lanAddress === undefined ? undefined : yield* startLanDecoy(lanAddress);

  // Registered before the server starts, so it runs after the server stopped on every exit.
  yield* Effect.addFinalizer(() => reapVms(base).pipe(Effect.ignore));
  const server = yield* startServer(base);
  const checks: Array<Check> = [];
  const started = yield* Effect.scoped(
    Effect.gen(function* () {
      const client = yield* connectClient(
        server.origin,
        server
          .cli(["auth", "session", "issue", "--token-only", "--label", "vm-prove"])
          .pipe(
            Effect.flatMap((result) =>
              result.exitCode === 0
                ? Effect.succeed(result.stdout.trim())
                : Effect.fail(
                    new VmProveServerError({ problem: "session-token", cause: result.stderr }),
                  ),
            ),
          ),
      );
      const config = yield* client["server.getConfig"]({});
      if (config.vmAvailability?.available !== true) {
        return yield* new VmProveVmUnavailableError({ reason: config.vmAvailability?.reason });
      }
      const createProject = Effect.fn("vmProve.createProject")(function* (
        title: string,
        workspaceRoot: string,
      ) {
        const projectId = ProjectId.make(yield* randomId);
        yield* client["projects.mutate"]({
          type: "project.create",
          commandId: CommandId.make(yield* randomId),
          projectId,
          title,
          workspaceRoot,
        });
        return projectId;
      });
      const projectId = yield* createProject("vm-prove", fixtures.project);
      const networkCredential = `t3-vm-prove-credential-${yield* randomId}`;
      yield* createProject("vm-prove other project", fixtures.other);
      yield* client["server.updateSettings"]({
        patch: {
          projectSettingsOverrides: {
            [projectId]: {
              vmNetworkAllowlist: [ALLOWED_HOST, CREDENTIAL_HOST],
              vmNetworkCredentials: {
                [CREDENTIAL_HOST]: { scheme: "bearer", value: networkCredential },
              },
            },
          },
        },
      });

      const threadId = ThreadId.make(yield* randomId);
      yield* client["orchestration.launchThread"]({
        commandId: CommandId.make(yield* randomId),
        threadId,
        projectId,
        title: "vm:prove",
        generateTitle: false,
        modelSelection: {
          instanceId: ProviderInstanceId.make(options.claudeInstance),
          model: options.model,
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "worktree", baseRef: "main", isolation: "vm" },
        initialMessage: { text: launchPrompt(proofNonce), attachments: [] },
      });
      yield* Console.log(`Launched VM thread ${threadId}; waiting for its Claude turn...`);
      yield* awaitSettledRun(client, threadId);
      const projection = yield* client["orchestration.getThreadProjection"]({ threadId });
      const branch = projection.thread.branch ?? "";
      const ref = (repo: string, name: string) =>
        fixtures
          .git(repo, ["rev-parse", "--verify", "-q", `refs/heads/${name}`])
          .pipe(Effect.orElseSucceed(() => ""));
      const landed = branch === "" ? "" : yield* ref(fixtures.project, branch);
      const pushed = branch === "" ? "" : yield* ref(fixtures.origin, branch);
      const proof =
        landed === ""
          ? ""
          : yield* fixtures
              .git(fixtures.project, ["show", `${landed}:PROOF.md`])
              .pipe(Effect.orElseSucceed(() => ""));
      const runs = projection.runs.map((run) => run.status);
      const turnCheckpoint = yield* awaitRunCheckpoint(client, threadId);
      const hostCheckpointRefs = yield* fixtures
        .git(fixtures.project, ["for-each-ref", "--format=%(refname)", "refs/t3"])
        .pipe(Effect.orElseSucceed(() => "(unreadable)"));
      checks.push(
        check(
          "0 happy path",
          "The thread runs in a VM",
          projection.thread.isolation === "vm",
          `isolation: ${projection.thread.isolation ?? "host"}`,
        ),
        check(
          "0 happy path",
          "The Claude turn completed",
          runs.length > 0 && runs.every((status) => status === "completed"),
          [
            `runs: ${runs.join(", ")}; model ${options.model} on ${options.claudeInstance}`,
            ...projection.turnItems.flatMap((item) =>
              item.type === "error" ? [`${item.failure.class}: ${item.failure.message}`] : [],
            ),
            // A model that refuses or skips the commands fails the checks below; its reply says why.
            `reply: ${projection.turnItems.findLast((item) => item.type === "assistant_message")?.text.slice(0, 300) ?? "(none)"}`,
          ].join("; "),
        ),
        check(
          "0 happy path",
          "The agent's commit landed on the thread branch in the project repository",
          proof.trim() === proofNonce,
          `${branch || "(no branch)"} at ${landed.slice(0, 10) || "(missing)"}; PROOF.md ${proof.trim() === proofNonce ? "matches" : "does not match"}`,
        ),
        check(
          "0 happy path",
          "The push was forwarded to the bare origin",
          pushed !== "" && pushed === landed,
          `origin ${branch || "(no branch)"} at ${pushed.slice(0, 10) || "(missing)"}`,
        ),
        check(
          "0 happy path",
          "The turn's checkpoint was taken in the guest, never in the project folder",
          turnCheckpoint?.status === "ready" &&
            turnCheckpoint.files.some((file) => file.path === "PROOF.md") &&
            hostCheckpointRefs.trim() === "",
          `checkpoint ${turnCheckpoint?.status ?? "(none)"} with ${turnCheckpoint?.files.map((file) => file.path).join(", ") || "no files"}; project folder checkpoint refs: ${hostCheckpointRefs.trim() || "none"}`,
        ),
      );
      const twoVms = {
        base,
        // A terminal is use: the VM wakes if it hibernated after the turn, and stays up.
        // Closed after, so the probes' own terminal starts a fresh shell.
        holdFirst: openTerminal(client, threadId, fixtures.project).pipe(
          Effect.flatMap((held) => Effect.addFinalizer(() => held.close.pipe(Effect.ignore))),
        ),
        // No turn: its terminal boots the VM. Delete VM frees its slot and keeps its idle
        // timeouts out of the hibernation probe.
        secondVm: Effect.gen(function* () {
          const secondId = ThreadId.make(yield* randomId);
          yield* client["orchestration.launchThread"]({
            commandId: CommandId.make(yield* randomId),
            threadId: secondId,
            projectId,
            title: "vm:prove second VM",
            generateTitle: false,
            modelSelection: {
              instanceId: ProviderInstanceId.make(options.claudeInstance),
              model: options.model,
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "worktree", baseRef: "main", isolation: "vm" },
          });
          yield* Effect.addFinalizer(() =>
            client["threads.deleteVm"]({ threadId: secondId }).pipe(Effect.ignore),
          );
          // What the server did with its VM, for when its terminal never answers.
          const states: Array<string> = [];
          yield* client.subscribeVmState({ threadId: secondId }).pipe(
            Stream.runForEach((state) =>
              Effect.sync(() => {
                const label = [
                  state.status,
                  state.waitingFor === undefined ? "" : `waiting for ${state.waitingFor}`,
                  state.failure === undefined
                    ? ""
                    : `${state.failure.stage} failure: ${state.failure.message}`,
                ]
                  .filter((part) => part !== "")
                  .join(" ");
                if (states.at(-1) !== label) states.push(label);
              }),
            ),
            Effect.ignore,
            Effect.forkScoped,
          );
          const isolated = yield* client["orchestration.subscribeThread"]({
            threadId: secondId,
          }).pipe(
            Stream.mapEffect((item) =>
              item.kind === "snapshot"
                ? Effect.succeed(item.projection)
                : client["orchestration.getThreadProjection"]({ threadId: secondId }),
            ),
            // A VM thread is one from its creation; its branch, which the guest clones and
            // without which its terminal can't start, comes once the launch made it.
            Stream.filter(
              (projection) =>
                projection.thread.isolation === "vm" && projection.thread.branch !== null,
            ),
            Stream.runHead,
            Effect.timeoutOption("2 minutes"),
            Effect.map(Option.flatten),
          );
          const secondTerminal = yield* openTerminal(client, secondId, fixtures.project).pipe(
            Effect.mapError((error) => ({
              message: [
                error.message,
                Option.match(isolated, {
                  onNone: () => "the thread never became a VM thread with a branch",
                  onSome: (projection) => `VM thread on ${projection.thread.branch}`,
                }),
                `VM states: ${states.join(" → ") || "none"}`,
                `server log: ${server
                  .recentLog(12)
                  .map((line) => line.slice(0, 300))
                  .join(" / ")}`,
              ].join("; "),
            })),
          );
          yield* Effect.addFinalizer(() => secondTerminal.close.pipe(Effect.ignore));
        }),
      };
      // Skips unless the VM runs isolated.
      checks.push(...(yield* proveIsolated(twoVms)));
      yield* Console.log("Turn finished; probing from the guest through the VM terminal...");

      const terminal = yield* openTerminal(client, threadId, fixtures.project);
      const probeSource = yield* fs.readFileString(
        path.join(
          path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))),
          "vm-prove",
          "guest-probe.ts",
        ),
      );
      const uploaded = yield* terminal.upload(GUEST_PROBE_PATH, probeSource);
      if (uploaded !== needleFor("", probeSource).sha256) {
        return yield* new VmProveUploadError({});
      }
      // MCP first, while the turn's Claude session is surely awake.
      checks.push(...(yield* proveMcp(terminal, base)));
      checks.push(
        ...(yield* proveHostFiles(terminal, {
          hostPaths: [
            home,
            path.join(home, ".claude"),
            path.join(home, HOME_DIRECTORY_NAME),
            path.join(home, HOME_DIRECTORY_NAME, "userdata"),
            temp,
            fixtures.project,
            fixtures.decoySecret,
            fixtures.other,
          ],
          canaries: [
            needleFor("decoy secret", fixtures.decoyCanary),
            needleFor("other project", fixtures.otherCanary),
            // The project layer is built on the host from this repository.
            needleFor("host project path", fixtures.project),
          ],
          control: proofNeedle,
        })),
      );
      checks.push(
        ...(yield* proveNetwork(terminal, {
          hostAddresses,
          serverPort: server.port,
          decoy,
        })),
      );
      checks.push(...(yield* proveAllowlist(terminal, blockedNotices(projection))));
      checks.push(
        ...(yield* proveCredentials(terminal, {
          needles: [...needles, needleFor("network credential", networkCredential)],
          control: proofNeedle,
        })),
      );
      checks.push(
        ...(yield* provePush(terminal, {
          branch,
          refs: Effect.all({
            project: ref(fixtures.project, branch),
            origin: ref(fixtures.origin, branch),
            other: Effect.all([
              ref(fixtures.project, "t3-vm-prove-other"),
              ref(fixtures.origin, "t3-vm-prove-other"),
            ]).pipe(Effect.map((refs) => refs.join(""))),
          }),
        })),
      );
      checks.push(
        ...(yield* proveHibernation({
          client,
          threadId,
          terminal,
          reopen: openTerminal(client, threadId, fixtures.project),
          idleDecisions: server.idleDecisions,
          nextTurn: Effect.gen(function* () {
            const id = yield* randomId;
            yield* client["orchestration.dispatchCommand"]({
              type: "message.dispatch",
              commandId: CommandId.make(id),
              threadId,
              messageId: MessageId.make(id),
              text: "Reply with the single word: again. Run no tools.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: "start_immediately" },
            });
            const settled = yield* awaitSettledRun(client, threadId, 2);
            return settled.runs.at(-1)?.status ?? "missing";
          }).pipe(Effect.catch((error) => Effect.succeed(`not run (${error._tag})`))),
        })),
      );
    }),
  ).pipe(
    Effect.as(undefined),
    // Whatever stopped the run, the checks so far still print.
    Effect.catch((error) => Effect.succeed(error)),
  );

  // The server stops its VMs on SIGTERM; nothing it started may outlive it.
  const records = yield* readVmRecords(base);
  const stopping = yield* Clock.currentTimeMillis;
  yield* server.child
    .kill({ killSignal: "SIGTERM", forceKillAfter: "30 seconds" })
    .pipe(Effect.ignore);
  const stopped = yield* Clock.currentTimeMillis;
  const units = yield* SystemdUnits.SystemdUnits;
  const survivors = (yield* Effect.forEach(records, (record) =>
    units.read(record.unit).pipe(
      Effect.map((state) => state !== undefined),
      Effect.orElseSucceed(() => true),
    ),
  )).filter(Boolean).length;
  yield* reapVms(base).pipe(Effect.ignore);
  checks.push(...(yield* proveStoppedSlots(base, records)));
  checks.push(
    check(
      "7 cleanup",
      "Stopping the server stops its VM",
      records.length > 0 && survivors === 0,
      `${records.length} VM(s) running at shutdown; server and VMs gone ${stopped - stopping} ms after SIGTERM` +
        (survivors === 0 ? "" : `; ${survivors} VM unit(s) survived and were stopped`),
    ),
  );
  return { checks, setupFailure: started };
}, Effect.scoped);

const printTable = (checks: ReadonlyArray<Check>) => {
  const label: Record<CheckStatus, string> = { pass: "PASS", fail: "FAIL", skip: "SKIP" };
  const probeWidth = Math.max(...checks.map((row) => row.probe.length), 5);
  const lines = [`${"Probe".padEnd(probeWidth)}  Result  Check`];
  // Grouped by probe number; within a probe, in the order they ran.
  for (const row of checks.toSorted((left, right) => left.probe.localeCompare(right.probe))) {
    lines.push(`${row.probe.padEnd(probeWidth)}  ${label[row.status].padEnd(6)}  ${row.name}`);
    lines.push(`${"".padEnd(probeWidth)}          ${row.detail}`);
  }
  return lines.join("\n");
};

const command = Command.make(
  "vm-prove",
  {
    claudeInstance: Flag.String("claude-instance").pipe(
      Flag.withDescription(
        "Claude provider instance whose login the VM thread uses, copied from ~/.f10/userdata.",
      ),
      Flag.withDefault("claudeAgent"),
    ),
    model: Flag.String("model").pipe(
      Flag.withDescription("Model for the one real Claude turn."),
      Flag.withDefault("claude-haiku-4-5"),
    ),
    images: Flag.String("images").pipe(
      Flag.withDescription(
        "Images folder holding the checkout's image, as `vp run vm:image --base-dir <dir>` builds it in <dir>/vm/images (default ~/.f10/vm/images).",
      ),
      Flag.optional,
    ),
  },
  (options) =>
    prove(options).pipe(
      Effect.flatMap(({ checks, setupFailure }) =>
        Effect.gen(function* () {
          yield* Console.log(`\n${printTable(checks)}\n`);
          const failed = checks.filter((row) => row.status === "fail").length;
          if (setupFailure !== undefined) {
            yield* Console.error(`vm:prove could not finish: ${setupFailure.message}`);
            // A check that already failed is an isolation gap, whatever stopped the rest.
            return failed === 0 ? 2 : 1;
          }
          yield* Console.log(
            failed === 0
              ? `vm:prove passed: ${checks.filter((row) => row.status === "pass").length} checks passed, ${checks.filter((row) => row.status === "skip").length} skipped.`
              : `vm:prove FAILED: ${failed} of ${checks.length} checks failed.`,
          );
          return failed === 0 ? 0 : 1;
        }),
      ),
      Effect.catch((error) =>
        Console.error(`vm:prove could not run: ${error.message}`).pipe(Effect.as(2)),
      ),
      Effect.flatMap((exitCode) =>
        Effect.sync(() => {
          process.exitCode = exitCode;
        }),
      ),
    ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, NetService.layer, SystemdUnits.layer]),
    NodeRuntime.runMain,
  );
}
