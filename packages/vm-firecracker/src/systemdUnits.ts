/**
 * VM processes as systemd units, over systemd's D-Bus API: the user manager on its private socket,
 * no bus daemon involved. Exits are reported from systemd's signals, since
 * `CollectMode=inactive-or-failed` unloads a unit the moment it stops and a later read finds nothing.
 */
import * as NodeNet from "node:net";

import {
  DBusError,
  Message,
  MessageType,
  Variant,
  sessionBus,
  type MessageBus,
} from "@particle/dbus-next";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { UnitSandbox } from "./vmLayout.ts";

const SYSTEMD = "org.freedesktop.systemd1";
const MANAGER_PATH = "/org/freedesktop/systemd1";
const MANAGER = "org.freedesktop.systemd1.Manager";
const UNIT = "org.freedesktop.systemd1.Unit";
const SERVICE = "org.freedesktop.systemd1.Service";
const PROPERTIES = "org.freedesktop.DBus.Properties";
const NO_SUCH_UNIT = "org.freedesktop.systemd1.NoSuchUnit";
const UNKNOWN_OBJECT = "org.freedesktop.DBus.Error.UnknownObject";
// A call in flight when the socket closes never settles in the library, and systemd answers in
// milliseconds, so a call this slow is treated as lost.
const CALL_TIMEOUT = Duration.seconds(10);
// Covers a user manager re-exec (`daemon-reexec`), which closes the socket for a moment.
const RECONNECT = Schedule.exponential("50 millis");
const RECONNECT_ATTEMPTS = 8;

export class SystemdConnectError extends Schema.TaggedError<SystemdConnectError>()(
  "SystemdConnectError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not reach the systemd user manager.";
  }
}

export class SystemdCallError extends Schema.TaggedError<SystemdCallError>()("SystemdCallError", {
  method: Schema.String,
  unit: Schema.optional(Schema.String),
  /** The D-Bus error name, such as `org.freedesktop.DBus.Error.AccessDenied`; none for a timeout or a closed connection. */
  dbusError: Schema.optional(Schema.String),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    const unit = this.unit === undefined ? "" : ` for ${this.unit}`;
    const reason = this.dbusError === undefined ? "" : `: ${this.dbusError}`;
    return `systemd's ${this.method}${unit} failed${reason}.`;
  }
}

export class SystemdJobError extends Schema.TaggedError<SystemdJobError>()("SystemdJobError", {
  method: Schema.String,
  unit: Schema.String,
  /** systemd's job result: `failed`, `canceled`, `timeout`, `dependency` or `skipped`. */
  result: Schema.String,
}) {
  override get message(): string {
    return `systemd's ${this.method} job for ${this.unit} ended with "${this.result}".`;
  }
}

export type SystemdUnitError = SystemdConnectError | SystemdCallError | SystemdJobError;

export interface UnitState {
  /** 0 when the unit has no main process. */
  readonly mainPid: number;
  /** `active`, `activating`, `deactivating`, `inactive`, `failed`, ... */
  readonly activeState: string;
  /** `success`, or why it failed: `exit-code`, `signal`, `core-dump`, `timeout`, ... */
  readonly result: string;
  /** The exit code, or the signal number when `result` is `signal` or `core-dump`. */
  readonly execMainStatus: number;
}

/**
 * What a watch reports. `Changed` can report `inactive` once before a unit starts. With
 * `CollectMode=inactive-or-failed`, `Removed` marks the exit and carries the last state systemd
 * sent, which holds `result` and `execMainStatus`. `Resync` follows a lost connection: events may
 * have been missed, so `read` the unit again.
 */
export type UnitEvent =
  | { readonly _tag: "Changed"; readonly state: UnitState }
  | { readonly _tag: "Removed"; readonly state: UnitState | undefined }
  | { readonly _tag: "Resync" };

export interface TransientUnit {
  /** `argv` includes argv[0]. */
  readonly execStart: { readonly path: string; readonly argv: ReadonlyArray<string> };
  readonly workingDirectory: string;
  /** Units this one stops after, at shutdown; see `ownUserUnit`. */
  readonly before?: ReadonlyArray<string> | undefined;
  readonly description?: string | undefined;
  /** systemd's D-Bus property names; see `sandboxProperty`. */
  readonly sandbox?: UnitSandbox | undefined;
}

/**
 * Booleans are `b`, strings `s` and lists `as`, except `RestrictAddressFamilies`, an allow-list,
 * `RestrictNamespaces`, a mask of the namespaces still allowed (`yes` allows none), and `UMask`,
 * octal text sent as a number.
 */
const sandboxProperty = ([name, value]: [string, UnitSandbox[string]]): [string, Variant] => {
  if (name === "RestrictAddressFamilies" && typeof value === "object") {
    return [name, new Variant("(bas)", [true, [...value]])];
  }
  if (name === "RestrictNamespaces" && value === true) return [name, new Variant("t", 0n)];
  if (name === "UMask" && typeof value === "string") {
    return [name, new Variant("u", Number.parseInt(value, 8))];
  }
  if (typeof value === "boolean") return [name, new Variant("b", value)];
  if (typeof value === "string") return [name, new Variant("s", value)];
  return [name, new Variant("as", [...value])];
};

export interface SystemdUnitsShape {
  /** Starts `name` (a `.service`) and waits for its start job. It unloads once it stops. */
  readonly startTransient: (
    name: string,
    unit: TransientUnit,
  ) => Effect.Effect<void, SystemdUnitError>;
  /**
   * Stops the unit; a unit that isn't loaded counts as stopped. Pass `wait: false` while the
   * server itself is stopping: its stop job would queue behind the server's own unit, so it then
   * ignores the unit's ordering and returns once queued.
   */
  readonly stop: (
    name: string,
    options?: { readonly wait?: boolean },
  ) => Effect.Effect<void, SystemdUnitError>;
  /** Loaded units whose names match a glob, such as `f10-vm-*`. */
  readonly list: (
    pattern: string,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly name: string; readonly activeState: string }>,
    SystemdUnitError
  >;
  /** Undefined when the unit isn't loaded. */
  readonly read: (name: string) => Effect.Effect<UnitState | undefined, SystemdUnitError>;
  /**
   * Follows the unit from now on, whether or not it is loaded yet: watch before starting it so
   * an early exit isn't missed. The stream runs until the scope closes, and fails only when the
   * connection is lost and can't be restored.
   */
  readonly watch: (
    name: string,
  ) => Effect.Effect<
    Stream.Stream<UnitEvent, SystemdConnectError>,
    SystemdConnectError,
    Scope.Scope
  >;
}

/** The user manager's units: the VMs. */
export class SystemdUnits extends Context.Service<SystemdUnits, SystemdUnitsShape>()(
  "@t3tools/vm-firecracker/systemdUnits",
) {}

/** The user manager's private socket; undefined when it can't be named. */
export const managerSocket = (environment: {
  readonly XDG_RUNTIME_DIR?: string | undefined;
}): string | undefined => {
  const runtimeDir = environment.XDG_RUNTIME_DIR;
  return runtimeDir === undefined || !runtimeDir.startsWith("/")
    ? undefined
    : `${runtimeDir}/systemd/private`;
};

/** systemd's object path for a unit (`bus_label_escape`): every byte but `[A-Za-z0-9]` as `_xx`. */
const unitObjectPath = (name: string): string =>
  `${MANAGER_PATH}/unit/${Array.from(new TextEncoder().encode(name), (byte, index) =>
    (byte >= 0x41 && byte <= 0x5a) ||
    (byte >= 0x61 && byte <= 0x7a) ||
    (index > 0 && byte >= 0x30 && byte <= 0x39)
      ? String.fromCharCode(byte)
      : `_${byte.toString(16).padStart(2, "0")}`,
  ).join("")}`;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const plain = (value: unknown): unknown => (value instanceof Variant ? plain(value.value) : value);

const stringOf = (value: unknown): string | undefined => {
  const unwrapped = plain(value);
  return typeof unwrapped === "string" ? unwrapped : undefined;
};

const numberOf = (value: unknown): number | undefined => {
  const unwrapped = plain(value);
  if (typeof unwrapped === "number") return unwrapped;
  return typeof unwrapped === "bigint" ? Number(unwrapped) : undefined;
};

const stateChanges = (properties: Readonly<Record<string, unknown>>): Partial<UnitState> => {
  const mainPid = numberOf(properties.MainPID);
  const activeState = stringOf(properties.ActiveState);
  const result = stringOf(properties.Result);
  const execMainStatus = numberOf(properties.ExecMainStatus);
  return {
    ...(mainPid === undefined ? {} : { mainPid }),
    ...(activeState === undefined ? {} : { activeState }),
    ...(result === undefined ? {} : { result }),
    ...(execMainStatus === undefined ? {} : { execMainStatus }),
  };
};

const fullState = (changes: Partial<UnitState>): UnitState => ({
  mainPid: 0,
  activeState: "inactive",
  result: "success",
  execMainStatus: 0,
  ...changes,
});

export type SystemdSignal =
  | {
      readonly _tag: "PropertiesChanged";
      readonly path: string;
      readonly changes: Partial<UnitState>;
    }
  | { readonly _tag: "UnitRemoved"; readonly path: string }
  | {
      readonly _tag: "JobRemoved";
      readonly job: string;
      readonly unit: string;
      readonly result: string;
    };

/** The signals a unit watch and a job wait need; everything else is undefined. */
export const decodeSignal = (message: Message): SystemdSignal | undefined => {
  if (message.type !== MessageType.SIGNAL) return undefined;
  const body: ReadonlyArray<unknown> = message.body ?? [];
  if (message.interface === PROPERTIES && message.member === "PropertiesChanged") {
    const [iface, changed] = body;
    if ((iface !== UNIT && iface !== SERVICE) || !isRecord(changed)) return undefined;
    return { _tag: "PropertiesChanged", path: message.path, changes: stateChanges(changed) };
  }
  if (message.interface !== MANAGER) return undefined;
  if (message.member === "UnitRemoved") {
    const path = body[1];
    return typeof path === "string" ? { _tag: "UnitRemoved", path } : undefined;
  }
  if (message.member === "JobRemoved") {
    const [, job, unit, result] = body;
    return typeof job === "string" && typeof unit === "string" && typeof result === "string"
      ? { _tag: "JobRemoved", job, unit, result }
      : undefined;
  }
  return undefined;
};

/**
 * The unit the process runs in when the user manager started it, from `/proc/self/cgroup`
 * (cgroup v2). Undefined outside the user manager, such as in an ssh session's scope.
 */
export const userUnitFromCgroup = (cgroup: string): string | undefined => {
  const line = cgroup.split("\n").find((entry) => entry.startsWith("0::/"));
  if (line === undefined) return undefined;
  const segments = line.slice("0::/".length).split("/");
  const manager = segments.findIndex((segment) => /^user@\d+\.service$/.test(segment));
  if (manager === -1) return undefined;
  // systemd prefixes `_` to cgroup names that could clash with kernel files.
  const unit = segments
    .slice(manager + 1)
    .map((segment) => (segment.startsWith("_") ? segment.slice(1) : segment))
    .find((segment) => !segment.endsWith(".slice"));
  return unit !== undefined && /\.(service|scope)$/.test(unit) ? unit : undefined;
};

/** The server's own unit in the user manager, for `Before=`; undefined outside it. */
export const ownUserUnit = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const cgroup = yield* fs.readFileString("/proc/self/cgroup").pipe(Effect.option);
  return cgroup._tag === "Some" ? userUnitFromCgroup(cgroup.value) : undefined;
}).pipe(Effect.withSpan("SystemdUnits.ownUserUnit"));

interface Connection {
  readonly bus: MessageBus;
  /** Rejects once the connection is gone, so calls in flight can't hang on it. */
  readonly closed: Promise<never>;
  readonly isOpen: () => boolean;
  readonly close: () => void;
}

type WatchItem = UnitEvent | { readonly _tag: "Lost" };

interface Watcher {
  readonly path: string;
  readonly queue: Queue.Queue<WatchItem>;
  seen: Partial<UnitState>;
}

interface JobEnd {
  readonly job: string;
  readonly result: string;
}

const make = Effect.fn("SystemdUnits.make")(function* () {
  const environment = yield* HostProcess.Environment;
  const watchers = new Map<string, Set<Watcher>>();
  const jobWaiters = new Map<string, Set<Queue.Queue<JobEnd>>>();
  const connectLock = Semaphore.makeUnsafe(1);
  let current: Connection | undefined;

  const connectError = (cause: unknown) => new SystemdConnectError({ cause });

  const busAddress = (): string | undefined => {
    const socket = managerSocket(environment);
    return socket === undefined ? undefined : `unix:path=${socket}`;
  };

  const dispatch = (signal: SystemdSignal) => {
    switch (signal._tag) {
      case "PropertiesChanged":
        for (const watcher of watchers.get(signal.path) ?? []) {
          watcher.seen = { ...watcher.seen, ...signal.changes };
          // systemd sends the Service properties first, then the Unit's with ActiveState.
          if (signal.changes.activeState !== undefined) {
            Queue.offerUnsafe(watcher.queue, { _tag: "Changed", state: fullState(watcher.seen) });
          }
        }
        return;
      case "UnitRemoved":
        for (const watcher of watchers.get(signal.path) ?? []) {
          const state =
            watcher.seen.activeState === undefined ? undefined : fullState(watcher.seen);
          watcher.seen = {};
          Queue.offerUnsafe(watcher.queue, { _tag: "Removed", state });
        }
        return;
      case "JobRemoved":
        for (const queue of jobWaiters.get(signal.unit) ?? []) {
          Queue.offerUnsafe(queue, { job: signal.job, result: signal.result });
        }
    }
  };

  const onLost = () => {
    for (const set of watchers.values()) {
      for (const watcher of set) {
        watcher.seen = {};
        Queue.offerUnsafe(watcher.queue, { _tag: "Lost" });
      }
    }
  };

  const callOn = (
    connection: Connection,
    method: string,
    request: {
      readonly destination?: string;
      readonly path?: string;
      readonly interface?: string;
      readonly signature?: string;
      readonly body?: ReadonlyArray<unknown>;
      readonly unit?: string | undefined;
    },
  ): Effect.Effect<ReadonlyArray<unknown>, SystemdCallError> => {
    const failure = (cause: unknown) =>
      new SystemdCallError({
        method,
        unit: request.unit,
        dbusError: cause instanceof DBusError ? cause.type : undefined,
        cause,
      });
    return Effect.tryPromise({
      try: async (): Promise<ReadonlyArray<unknown>> => {
        const reply = await Promise.race([
          connection.bus.call(
            new Message({
              destination: request.destination ?? SYSTEMD,
              path: request.path ?? MANAGER_PATH,
              interface: request.interface ?? MANAGER,
              member: method,
              signature: request.signature ?? "",
              body: [...(request.body ?? [])],
            }),
          ),
          connection.closed,
        ]);
        return reply?.body ?? [];
      },
      catch: failure,
    }).pipe(
      Effect.timeoutOrElse({
        duration: CALL_TIMEOUT,
        orElse: () => Effect.fail(failure(new Error(`No reply within ${CALL_TIMEOUT}`))),
      }),
    );
  };

  const open = Effect.gen(function* () {
    const address = busAddress();
    if (address === undefined) {
      return yield* connectError(new Error("XDG_RUNTIME_DIR is not set"));
    }
    const bus = sessionBus({ busAddress: address });
    const transport: unknown = isRecord(Reflect.get(bus, "_connection"))
      ? Reflect.get(Reflect.get(bus, "_connection"), "stream")
      : undefined;
    if (!(transport instanceof NodeNet.Socket)) {
      bus.disconnect();
      return yield* connectError(new Error("The D-Bus transport is not a socket"));
    }
    let open = true;
    const { promise: closed, reject } = Promise.withResolvers<never>();
    closed.catch(() => undefined);
    const connection: Connection = {
      bus,
      closed,
      // The socket stops being writable before its `close` event arrives.
      isOpen: () => open && transport.writable,
      close: () => {
        if (!open) return;
        open = false;
        reject(new Error("The connection to systemd closed"));
        transport.destroy();
        if (current === connection) {
          current = undefined;
          onLost();
        }
      },
    };
    // Any unhandled `error` event crashes the process. The library sends `Hello`, which the user
    // manager's private socket answers with a D-Bus error; only transport errors end the connection.
    bus.on("error", (error: unknown) => {
      if (!(error instanceof DBusError)) connection.close();
    });
    transport.on("end", connection.close);
    transport.on("close", connection.close);
    bus.on("message", (message: Message) => {
      const signal = decodeSignal(message);
      if (signal !== undefined) dispatch(signal);
    });

    // systemd sends every signal to the private socket regardless; a bus would need it.
    yield* callOn(connection, "Subscribe", {}).pipe(
      Effect.mapError(connectError),
      Effect.tapError(() => Effect.sync(connection.close)),
    );
    return connection;
  });

  const connection = Effect.suspend(() => {
    if (current?.isOpen() === true) return Effect.succeed(current);
    // Closing it here, not on its late `close` event, still tells watchers they missed events.
    current?.close();
    return open.pipe(Effect.tap((opened) => Effect.sync(() => (current = opened))));
  }).pipe(Semaphore.withPermit(connectLock));

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      const last = current;
      current = undefined;
      last?.close();
    }),
  );

  const call = (method: string, request: Parameters<typeof callOn>[2]) =>
    connection.pipe(Effect.flatMap((opened) => callOn(opened, method, request)));

  const missing = (error: SystemdCallError, names: ReadonlyArray<string>) =>
    error.dbusError !== undefined && names.includes(error.dbusError);

  /** Runs a method that queues a job and waits for systemd to finish it. */
  const runJob = Effect.fn("SystemdUnits.runJob")(function* (
    method: string,
    unit: string,
    request: { readonly signature: string; readonly body: ReadonlyArray<unknown> },
  ) {
    const opened = yield* connection;
    const ends = yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<JobEnd>();
        const set = jobWaiters.get(unit) ?? new Set();
        set.add(queue);
        jobWaiters.set(unit, set);
        return queue;
      }),
      (queue) =>
        Effect.sync(() => {
          const set = jobWaiters.get(unit);
          set?.delete(queue);
          if (set?.size === 0) jobWaiters.delete(unit);
        }),
    );
    const [job] = yield* callOn(opened, method, { ...request, unit });
    const lost = Effect.tryPromise({
      try: () => opened.closed,
      catch: (cause) => new SystemdCallError({ method, unit, cause }),
    });
    const result = yield* Effect.raceFirst(
      Queue.take(ends).pipe(
        Effect.repeat({ until: (end) => end.job === job }),
        Effect.map((end) => end.result),
      ),
      lost,
    );
    if (result !== "done") return yield* new SystemdJobError({ method, unit, result });
  }, Effect.scoped);

  const startTransient = Effect.fn("SystemdUnits.startTransient")(function* (
    name: string,
    unit: TransientUnit,
  ) {
    yield* Effect.annotateCurrentSpan({ unit: name });
    const properties: Array<[string, Variant]> = [
      // The start job fails when the binary can't be executed, instead of the unit failing later.
      ["Type", new Variant("s", "exec")],
      [
        "ExecStart",
        new Variant("a(sasb)", [[unit.execStart.path, [...unit.execStart.argv], false]]),
      ],
      ["WorkingDirectory", new Variant("s", unit.workingDirectory)],
      ["CollectMode", new Variant("s", "inactive-or-failed")],
      ...Object.entries(unit.sandbox ?? {}).map(sandboxProperty),
    ];
    if (unit.before !== undefined && unit.before.length > 0) {
      properties.push(["Before", new Variant("as", [...unit.before])]);
    }
    if (unit.description !== undefined) {
      properties.push(["Description", new Variant("s", unit.description)]);
    }
    yield* runJob("StartTransientUnit", name, {
      signature: "ssa(sv)a(sa(sv))",
      body: [name, "fail", properties, []],
    });
  });

  const stop = Effect.fn("SystemdUnits.stop")(function* (
    name: string,
    options?: { readonly wait?: boolean },
  ) {
    yield* Effect.annotateCurrentSpan({ unit: name });
    const stopping: Effect.Effect<void, SystemdUnitError> =
      options?.wait === false
        ? call("StopUnit", {
            signature: "ss",
            body: [name, "ignore-dependencies"],
            unit: name,
          })
        : runJob("StopUnit", name, { signature: "ss", body: [name, "replace"] });
    yield* stopping.pipe(
      Effect.catchIf(
        (error) => error._tag === "SystemdCallError" && missing(error, [NO_SUCH_UNIT]),
        () => Effect.void,
      ),
    );
  });

  const list = Effect.fn("SystemdUnits.list")(function* (pattern: string) {
    const [units] = yield* call("ListUnitsByPatterns", {
      signature: "asas",
      body: [[], [pattern]],
    });
    return (Array.isArray(units) ? units : []).flatMap((row: unknown) => {
      if (!Array.isArray(row)) return [];
      const [name, , , activeState] = row;
      return typeof name === "string" && typeof activeState === "string"
        ? [{ name, activeState }]
        : [];
    });
  });

  const read = Effect.fn("SystemdUnits.read")(function* (name: string) {
    yield* Effect.annotateCurrentSpan({ unit: name });
    const properties = (path: string, iface: string) =>
      call("GetAll", {
        path,
        interface: PROPERTIES,
        signature: "s",
        body: [iface],
        unit: name,
      }).pipe(Effect.map(([all]) => (isRecord(all) ? stateChanges(all) : {})));
    return yield* Effect.gen(function* () {
      const [path] = yield* call("GetUnit", { signature: "s", body: [name], unit: name });
      if (typeof path !== "string") return undefined;
      const service = yield* properties(path, SERVICE);
      const unit = yield* properties(path, UNIT);
      return fullState({ ...service, ...unit });
    }).pipe(
      // Collected between the two calls: the object is gone too.
      Effect.catchIf(
        (error) =>
          error._tag === "SystemdCallError" && missing(error, [NO_SUCH_UNIT, UNKNOWN_OBJECT]),
        () => Effect.undefined,
      ),
    );
  });

  const reconnect = connection.pipe(
    Effect.retry({ schedule: RECONNECT, times: RECONNECT_ATTEMPTS }),
  );

  const watch = Effect.fn("SystemdUnits.watch")(function* (name: string) {
    yield* Effect.annotateCurrentSpan({ unit: name });
    const path = unitObjectPath(name);
    const watcher = yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const created: Watcher = { path, queue: yield* Queue.unbounded<WatchItem>(), seen: {} };
        const set = watchers.get(path) ?? new Set();
        set.add(created);
        watchers.set(path, set);
        return created;
      }),
      (registered) =>
        Effect.sync(() => {
          const set = watchers.get(path);
          set?.delete(registered);
          if (set?.size === 0) watchers.delete(path);
        }),
    );
    yield* connection;
    return Stream.fromQueue(watcher.queue).pipe(
      Stream.mapEffect((item): Effect.Effect<UnitEvent, SystemdConnectError> =>
        item._tag === "Lost"
          ? reconnect.pipe(Effect.as({ _tag: "Resync" } as const))
          : Effect.succeed(item),
      ),
    );
  });

  return {
    startTransient,
    stop,
    list,
    read,
    watch,
  } satisfies SystemdUnitsShape;
});

export const layer = Layer.effect(SystemdUnits, make());
