/**
 * Which slot, and so which uid, each isolated VM holds. The map is the user's, shared by all its T3
 * homes; entries name their home's `vm/slots` and their unit, free once that slot directory is
 * gone and the unit isn't loaded.
 * Changes run under `flock` held by a child process, which the kernel releases if the server dies.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { formatSlot, SLOT_LIMIT } from "./vmLayout.ts";

export class VmSlotError extends Schema.TaggedError<VmSlotError>()("VmSlotError", {
  // `full`: every slot the user's ids allow is taken.
  reason: Schema.Literals(["lock", "unreadable", "write", "full"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `The VMs' slot map failed (${this.reason}).`;
  }
}

const Slot = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: SLOT_LIMIT - 1 }));
const SlotMap = Schema.Struct({
  version: Schema.Literal(1),
  /** VM id → its slot, the slots folder it is in, and its unit. */
  slots: Schema.Record(
    Schema.String,
    Schema.Struct({
      slot: Slot,
      slotsDirectory: Schema.String,
      unit: Schema.optionalKey(Schema.String),
    }),
  ),
});
const SlotMapJson = Schema.fromJsonString(SlotMap);
const decodeMap = Schema.decodeUnknownEffect(SlotMapJson);
const encodeMap = Schema.encodeEffect(SlotMapJson);

export const SLOT_MAP_FILE = "slots.json";
const LOCK_FILE = "slots.lock";
const LOCK_TIMEOUT_SECONDS = "10";

export const makeVmSlots = Effect.fnUntraced(function* (input: {
  /** The user's folder holding the map. */
  readonly mapDirectory: string;
  /** Where each slot's directory is made: this T3 home's `vm/slots`. */
  readonly slotsDirectory: string;
  /**
   * Whether a unit is loaded in the manager running the map's VMs: a shared entry whose slot
   * directory is gone still holds its uid while its unit runs. True when that can't be told.
   */
  readonly unitLoaded?: (unit: string) => Effect.Effect<boolean>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const mapFile = path.join(input.mapDirectory, SLOT_MAP_FILE);

  interface Entry {
    readonly slot: number;
    readonly slotsDirectory: string;
    readonly unit?: string;
  }

  // Written by rename, so a read never needs the lock. An unreadable map never reads as empty:
  // every slot would look free.
  const readAll: Effect.Effect<ReadonlyMap<string, Entry>, VmSlotError> = Effect.gen(function* () {
    const text = yield* fs.readFileString(mapFile).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (text === undefined) return new Map<string, Entry>();
    return new Map(Object.entries((yield* decodeMap(text)).slots));
  }).pipe(Effect.mapError((cause) => new VmSlotError({ reason: "unreadable", cause })));

  /** This T3 home's VMs and their slots. */
  const read: Effect.Effect<ReadonlyMap<string, number>, VmSlotError> = readAll.pipe(
    Effect.map(
      (entries) =>
        new Map(
          Array.from(entries)
            .filter(([, entry]) => entry.slotsDirectory === input.slotsDirectory)
            .map(([vm, entry]) => [vm, entry.slot]),
        ),
    ),
  );

  const write = Effect.fnUntraced(
    function* (entries: ReadonlyMap<string, Entry>) {
      const pending = `${mapFile}.${process.pid}.pending`;
      const text = yield* encodeMap({ version: 1, slots: Object.fromEntries(entries) });
      yield* fs.writeFileString(pending, text, { mode: 0o600 });
      yield* fs.rename(pending, mapFile);
    },
    Effect.mapError((cause) => new VmSlotError({ reason: "write", cause })),
  );

  // `-o`: only flock holds the lock, not the shell; the shell ends when its stdin, this server's
  // pipe, closes, so flock never outlives the server.
  const locked = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const lockError = (cause?: unknown) => new VmSlotError({ reason: "lock", cause });
        const holder = yield* spawner
          .spawn(
            ChildProcess.make(
              "flock",
              [
                "-o",
                "-w",
                LOCK_TIMEOUT_SECONDS,
                path.join(input.mapDirectory, LOCK_FILE),
                "/bin/sh",
                "-c",
                "echo locked && exec cat",
              ],
              { env: { PATH: "/usr/bin:/bin" }, extendEnv: false },
            ),
          )
          .pipe(Effect.mapError(lockError));
        const first = yield* holder.stdout.pipe(
          Stream.decodeText(),
          Stream.runHead,
          Effect.mapError(lockError),
        );
        if (!Option.getOrElse(first, () => "").startsWith("locked")) return yield* lockError();
        return yield* effect;
      }),
    );

  const lookup = (vmId: string) =>
    read.pipe(Effect.map((slots) => Option.fromNullishOr(slots.get(vmId))));

  /**
   * The VM's slot, assigning it the first free one: in no map entry and with no directory. Its
   * directory is made by `create` under the lock, so there an entry without one is left by a
   * delete whose slot never went back, and it is dropped; a slot with a directory never is.
   */
  const slotFor = Effect.fn("VmSlots.slotFor")(function* <E, R>(
    vmId: string,
    create: (slot: number) => Effect.Effect<void, E, R>,
    options: {
      /** Slots from 0 up to this are free to take. */
      readonly capacity?: number;
      /** The VM's unit, recorded in its entry. */
      readonly unit?: string;
    } = {},
  ) {
    const capacity = options.capacity ?? SLOT_LIMIT;
    const hasDirectory = (slot: number, slotsDirectory = input.slotsDirectory) =>
      fs.exists(path.join(slotsDirectory, formatSlot(slot))).pipe(Effect.orElseSucceed(() => true));
    const unitLoaded = (unit: string | undefined) =>
      unit === undefined || input.unitLoaded === undefined
        ? Effect.succeed(false)
        : input.unitLoaded(unit);
    const known = yield* lookup(vmId);
    if (Option.isSome(known) && (yield* hasDirectory(known.value))) return known.value;
    return yield* locked(
      Effect.gen(function* () {
        const entries = new Map(yield* readAll);
        let changed = false;
        for (const [vm, entry] of entries) {
          if (
            vm !== vmId &&
            !(yield* hasDirectory(entry.slot, entry.slotsDirectory)) &&
            !(yield* unitLoaded(entry.unit))
          ) {
            entries.delete(vm);
            changed = true;
          }
        }
        const entryAt = (slot: number): Entry => ({
          slot,
          slotsDirectory: input.slotsDirectory,
          ...(options.unit === undefined ? {} : { unit: options.unit }),
        });
        const own = entries.get(vmId);
        let slot = own?.slotsDirectory === input.slotsDirectory ? own.slot : undefined;
        if (slot !== undefined && own?.unit !== options.unit) {
          entries.set(vmId, entryAt(slot));
          changed = true;
        }
        if (slot === undefined) {
          const taken = new Set(Array.from(entries.values(), (entry) => entry.slot));
          const limit = Math.min(capacity, SLOT_LIMIT);
          for (let free = 0; free < limit && slot === undefined; free++) {
            // A directory no entry names holds something; it never goes to another thread.
            if (!taken.has(free) && !(yield* hasDirectory(free))) slot = free;
          }
          if (slot === undefined) return yield* new VmSlotError({ reason: "full" });
          entries.set(vmId, entryAt(slot));
          changed = true;
        }
        if (changed) yield* write(entries);
        if (!(yield* hasDirectory(slot))) yield* create(slot);
        return slot;
      }),
    );
  });

  const freeSlot = Effect.fn("VmSlots.freeSlot")(function* (vmId: string) {
    yield* locked(
      Effect.gen(function* () {
        const entries = new Map(yield* readAll);
        if (entries.delete(vmId)) yield* write(entries);
      }),
    );
  });

  return { read, lookup, slotFor, freeSlot };
});

export type VmSlots = Effect.Success<ReturnType<typeof makeVmSlots>>;
