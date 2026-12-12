/**
 * Which server runs a thread's VM unit, so a restarted server stops units a dead server left
 * running, and two servers sharing a T3 home never boot the same disk. A pid alone can be reused;
 * boot id plus start time identifies the owning server.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { SystemdUnitsShape } from "./systemdUnits.ts";

const ProcessIdentity = Schema.Struct({
  pid: Schema.Int.check(Schema.isGreaterThan(1)),
  startTime: Schema.String,
});
type ProcessIdentity = typeof ProcessIdentity.Type;

// `f10-vm-<id>.service` in the user manager.
const UNIT_NAME = /^f10-vm-([0-9a-f]{16})\.service$/u;

/** Only names the runtime gives, so a record on disk can never name another unit to stop. */
const VmUnitName = Schema.String.check(Schema.isPattern(UNIT_NAME));

const VmProcessRecord = Schema.Struct({
  version: Schema.Literal(2),
  stateDir: Schema.String,
  owner: ProcessIdentity,
  unit: VmUnitName,
});
type VmProcessRecord = typeof VmProcessRecord.Type;

const RecordJson = Schema.fromJsonString(VmProcessRecord);
const decodeRecord = Schema.decodeUnknownEffect(RecordJson);
const encodeRecord = Schema.encodeEffect(RecordJson);

export const RECORD_FILE = "firecracker.pid.json";

/** `<id>` is the VM id, 16 hex digits. */
export const vmUnitName = (id: string) => `f10-vm-${id}.service`;

/** Where the host reaches VMs' sockets: short, since a unix socket path must fit in 107 bytes. */
export const vmRuntimeRoot = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const xdgRuntime = (yield* HostProcess.Environment).XDG_RUNTIME_DIR;
  return xdgRuntime !== undefined && path.isAbsolute(xdgRuntime) && (yield* fs.exists(xdgRuntime))
    ? path.join(xdgRuntime, "t3vm")
    : `/tmp/t3vm-${(yield* HostProcess.UserId) ?? "user"}`;
});

/** The link in `runtimeRoot` to a unit's socket directory, named by its VM id. */
export const vmRuntimeLink = (runtimeRoot: string, unit: string, path: Path.Path) => {
  const match = UNIT_NAME.exec(unit);
  return path.join(runtimeRoot, match?.[1] ?? unit);
};

/** `<boot id>:<start time>`, or undefined when the process is gone or a zombie. */
export const processIdentity = Effect.fn("VmRuntime.processIdentity")(function* (pid: number) {
  const fs = yield* FileSystem.FileSystem;
  const read = (file: string) => fs.readFileString(file).pipe(Effect.option);
  const boot = yield* read("/proc/sys/kernel/random/boot_id");
  const stat = yield* read(`/proc/${pid}/stat`);
  if (Option.isNone(boot) || Option.isNone(stat)) return undefined;
  // Fields after the parenthesised command name, which may itself contain spaces.
  const fields = stat.value.slice(stat.value.lastIndexOf(")") + 2).split(" ");
  const state = fields[0];
  const startTime = fields[19];
  if (state === undefined || state === "Z" || startTime === undefined) return undefined;
  return `${boot.value.trim()}:${startTime}`;
});

export const isAlive = (process: ProcessIdentity) =>
  processIdentity(process.pid).pipe(Effect.map((identity) => identity === process.startTime));

export const writeRecord = Effect.fn("VmRuntime.writeRecord")(function* (
  file: string,
  record: VmProcessRecord,
) {
  const fs = yield* FileSystem.FileSystem;
  const pending = `${file}.pending`;
  // Owner only: an isolated VM's uid enters the directory, and must not read who runs it.
  yield* fs.writeFileString(pending, yield* encodeRecord(record).pipe(Effect.orDie), {
    mode: 0o600,
  });
  yield* fs.rename(pending, file);
});

/** A missing or unreadable record authorizes nothing. */
export const readRecord = Effect.fn("VmRuntime.readRecord")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(file).pipe(Effect.flatMap(decodeRecord), Effect.option);
});

export const removeRecord = Effect.fn("VmRuntime.removeRecord")(function* (input: {
  readonly file: string;
  readonly record: VmProcessRecord;
  readonly runtimeRoot: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs
    .remove(vmRuntimeLink(input.runtimeRoot, input.record.unit, path), {
      recursive: true,
      force: true,
    })
    .pipe(Effect.ignore);
  yield* fs.remove(input.file, { force: true }).pipe(Effect.ignore);
});

/**
 * Stops VM units whose owning server is gone, and removes their records and socket links. Units
 * of a live server (another one using this T3 home) stay, and so do units no record names: they
 * belong to another T3 home. `units` and `pattern` name the manager the threads' VMs run in;
 * `release` undoes what a stopped VM's directory granted it, before its record goes.
 */
export const reapOrphans = Effect.fn("VmRuntime.reapOrphans")(function* (input: {
  readonly threadsDirectory: string;
  readonly runtimeRoot: string;
  readonly units: SystemdUnitsShape;
  readonly pattern: string;
  readonly release?: ((directory: string) => Effect.Effect<void>) | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const units = input.units;
  const loaded = yield* units.list(input.pattern).pipe(
    Effect.map((listed) => new Set(listed.map((unit) => unit.name))),
    Effect.tapError((cause) => Effect.logWarning("Could not list VM units to reap", { cause })),
    Effect.option,
  );
  if (Option.isNone(loaded)) return;
  const threads = yield* fs
    .readDirectory(input.threadsDirectory)
    .pipe(Effect.orElseSucceed(() => []));
  for (const thread of threads) {
    const file = path.join(input.threadsDirectory, thread, RECORD_FILE);
    const record = yield* readRecord(file);
    if (Option.isNone(record) || (yield* isAlive(record.value.owner))) continue;
    if (loaded.value.has(record.value.unit)) {
      const stopped = yield* units.stop(record.value.unit).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Could not stop a VM left by a previous server", { thread, cause }),
        ),
        Effect.isSuccess,
      );
      if (!stopped) continue;
    }
    if (input.release !== undefined)
      yield* input.release(path.join(input.threadsDirectory, thread));
    yield* removeRecord({ file, record: record.value, runtimeRoot: input.runtimeRoot });
  }
});
