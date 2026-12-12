// @effect-diagnostics nodeBuiltinImport:off - gating checks for the user manager's socket once, before any Effect runs.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { Message, MessageType, Variant } from "@particle/dbus-next";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { VM_UNIT_SANDBOX } from "./vmLayout.ts";
import * as SystemdUnits from "./systemdUnits.ts";

const signal = (fields: {
  readonly path: string;
  readonly interface: string;
  readonly member: string;
  readonly body: ReadonlyArray<unknown>;
}) => new Message({ type: MessageType.SIGNAL, ...fields, body: [...fields.body] });

describe("decodeSignal", () => {
  it("reads a service's exit from PropertiesChanged and the job and unit ends from the manager", () => {
    const path = "/org/freedesktop/systemd1/unit/f10_2dvm_2dabc_2eservice";
    assert.deepStrictEqual(
      SystemdUnits.decodeSignal(
        signal({
          path,
          interface: "org.freedesktop.DBus.Properties",
          member: "PropertiesChanged",
          body: [
            "org.freedesktop.systemd1.Service",
            {
              Result: new Variant("s", "signal"),
              ExecMainStatus: new Variant("i", 9),
              MainPID: new Variant("u", 0),
              ExecMainExitTimestamp: new Variant("t", 1_700_000_000_000_000n),
            },
            [],
          ],
        }),
      ),
      {
        _tag: "PropertiesChanged",
        path,
        changes: { mainPid: 0, result: "signal", execMainStatus: 9 },
      },
    );
    assert.strictEqual(
      SystemdUnits.decodeSignal(
        signal({
          path: "/org/freedesktop/systemd1/unit/home_2emount",
          interface: "org.freedesktop.DBus.Properties",
          member: "PropertiesChanged",
          body: ["org.freedesktop.systemd1.Mount", { Result: new Variant("s", "success") }, []],
        }),
      ),
      undefined,
    );
    assert.deepStrictEqual(
      SystemdUnits.decodeSignal(
        signal({
          path: "/org/freedesktop/systemd1",
          interface: "org.freedesktop.systemd1.Manager",
          member: "JobRemoved",
          body: [7, "/org/freedesktop/systemd1/job/7", "f10-vm-abc.service", "done"],
        }),
      ),
      {
        _tag: "JobRemoved",
        job: "/org/freedesktop/systemd1/job/7",
        unit: "f10-vm-abc.service",
        result: "done",
      },
    );
    assert.deepStrictEqual(
      SystemdUnits.decodeSignal(
        signal({
          path: "/org/freedesktop/systemd1",
          interface: "org.freedesktop.systemd1.Manager",
          member: "UnitRemoved",
          body: ["f10-vm-abc.service", path],
        }),
      ),
      { _tag: "UnitRemoved", path },
    );
  });
});

describe("userUnitFromCgroup", () => {
  it.each([
    [
      "a user service",
      "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-t3code.service\n",
      "app-t3code.service",
    ],
    [
      "a terminal's scope in a nested slice",
      "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-org.gnome.Terminal.slice/vte-spawn-1.scope\n",
      "vte-spawn-1.scope",
    ],
    [
      "a delegated subgroup of a service",
      "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-t3code.service/payload\n",
      "app-t3code.service",
    ],
    ["an ssh session", "0::/user.slice/user-1000.slice/session-3.scope\n", undefined],
    ["a container", "0::/\n", undefined],
  ])("finds the unit of %s", (_, cgroup, unit) => {
    assert.strictEqual(SystemdUnits.userUnitFromCgroup(cgroup), unit);
  });
});

const runtimeDir = HostProcess.Environment.defaultValue().XDG_RUNTIME_DIR;
const hasUserManager =
  runtimeDir !== undefined && NodeFS.existsSync(`${runtimeDir}/systemd/private`);

const removal = (events: Stream.Stream<SystemdUnits.UnitEvent, SystemdUnits.SystemdConnectError>) =>
  events.pipe(
    Stream.filter((event) => event._tag === "Removed"),
    Stream.runHead,
    Effect.map((event) => (event._tag === "Some" ? event.value.state : undefined)),
  );

describe("the user manager", () => {
  it.live.runIf(hasUserManager)("runs a transient unit to its exit and stops one", () =>
    Effect.gen(function* () {
      const units = yield* SystemdUnits.SystemdUnits;
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-systemd-units-" });
      const prefix = `f10-vm-test-${process.pid}`;
      const unit = (name: string, argv: ReadonlyArray<string>) => ({
        execStart: { path: argv[0]!, argv },
        workingDirectory: directory,
        description: "T3 Code systemd unit client test",
      });
      yield* Effect.addFinalizer(() =>
        units.list(`${prefix}-*`).pipe(
          Effect.flatMap((left) =>
            Effect.forEach(left, ({ name }) => units.stop(name, { wait: false })),
          ),
          Effect.ignore,
        ),
      );

      const failing = `${prefix}-exit.service`;
      const failingEvents = yield* units.watch(failing);
      yield* units.startTransient(failing, unit(failing, ["/bin/sh", "-c", "exit 3"]));
      const failed = yield* removal(failingEvents);
      assert.strictEqual(failed?.result, "exit-code");
      assert.strictEqual(failed?.execMainStatus, 3);

      const stopped = `${prefix}-stop.service`;
      // With the contained VM's sandbox, so systemd rejects any property sent with the wrong type.
      yield* units.startTransient(stopped, {
        ...unit(stopped, ["/bin/sleep", "30"]),
        sandbox: {
          ...VM_UNIT_SANDBOX,
          ReadWritePaths: [directory],
          PrivateUsersEx: "self",
          RestrictNamespaces: true,
        },
      });
      const running = yield* units.read(stopped);
      assert.strictEqual(running?.activeState, "active");
      assert.isAbove(running?.mainPid ?? 0, 0);
      assert.deepStrictEqual(yield* units.list(`${prefix}-*`), [
        { name: stopped, activeState: "active" },
      ]);
      yield* units.stop(stopped);
      assert.strictEqual(yield* units.read(stopped), undefined);
      assert.deepStrictEqual(yield* units.list(`${prefix}-*`), []);

      // As at shutdown: a unit ordered before one whose stop is still running would wait for it,
      // here for half a minute, unless its stop ignores the ordering.
      const blocker = `${prefix}-blocker.service`;
      yield* units.startTransient(
        blocker,
        unit(blocker, ["/bin/sh", "-c", 'trap "" TERM; exec sleep 30']),
      );
      const ended = `${prefix}-ended.service`;
      const endedEvents = yield* units.watch(ended);
      yield* units.startTransient(ended, {
        ...unit(ended, ["/bin/sleep", "30"]),
        before: [blocker],
      });
      yield* units.stop(blocker, { wait: false });
      yield* units.stop(ended, { wait: false });
      yield* removal(endedEvents).pipe(Effect.timeout("5 seconds"));
      assert.strictEqual(yield* units.read(ended), undefined);
      yield* units.stop(ended, { wait: false });
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(SystemdUnits.layer, NodeServices.layer))),
  );
});
