import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { makeVmSlots, SLOT_MAP_FILE } from "./vmSlots.ts";

describe("vmSlots", () => {
  it.live("gives each VM the first free slot, keeps it, and frees it again", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-slots-" });
      const input = {
        mapDirectory: path.join(root, "slot-map"),
        slotsDirectory: path.join(root, "slots"),
      };
      yield* fs.makeDirectory(input.mapDirectory);
      // Slot 1's directory outlived its map entry: it holds something, so no thread gets it.
      yield* fs.makeDirectory(path.join(input.slotsDirectory, "00001"), { recursive: true });
      // Two T3 homes of one user, sharing the map.
      const first = yield* makeVmSlots(input);
      const second = yield* makeVmSlots(input);
      const slotDirectory = (slot: number) =>
        path.join(input.slotsDirectory, String(slot).padStart(5, "0"));
      // As the runtime does, under the lock.
      const create = (slot: number) => fs.makeDirectory(slotDirectory(slot), { recursive: true });

      const ids = Array.from({ length: 12 }, (_, index) => `vm-${index}`);
      const assigned = yield* Effect.forEach(
        ids,
        (id, index) => (index % 2 === 0 ? first : second).slotFor(id, create),
        { concurrency: "unbounded" },
      );
      assert.deepEqual(
        [...assigned].sort((left, right) => left - right),
        [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      );
      assert.equal(yield* second.slotFor("vm-0", create), assigned[0]);

      // As Delete VM does: the directory goes, then the slot goes back.
      yield* fs.remove(slotDirectory(assigned[0] ?? -1), { recursive: true });
      yield* first.freeSlot("vm-0");
      assert.isTrue(Option.isNone(yield* second.lookup("vm-0")));
      assert.equal(yield* second.slotFor("vm-new", create), assigned[0]);
      // A delete that removed vm-1's directory but never freed its slot: the next assignment
      // drops the entry and hands the slot out again.
      yield* fs.remove(slotDirectory(assigned[1] ?? -1), { recursive: true });
      assert.equal(yield* first.slotFor("vm-later", create), assigned[1]);
      // A VM whose directory went keeps its slot, which it makes again.
      yield* fs.remove(slotDirectory(assigned[2] ?? -1), { recursive: true });
      assert.equal(yield* first.slotFor("vm-2", create), assigned[2]);
      assert.isTrue(yield* fs.exists(slotDirectory(assigned[2] ?? -1)));
      const written = JSON.parse(
        yield* fs.readFileString(path.join(input.mapDirectory, SLOT_MAP_FILE)),
      );
      assert.equal(written.slots["vm-new"].slot, assigned[0]);
      assert.equal(written.slots["vm-later"].slot, assigned[1]);
      assert.isUndefined(written.slots["vm-0"]);
      assert.isUndefined(written.slots["vm-1"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("shares one map between T3 homes with slots folders of their own", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-slots-" });
      const mapDirectory = path.join(root, "state");
      yield* fs.makeDirectory(mapDirectory);
      const loaded = new Set<string>();
      const home = (name: string) => {
        const slotsDirectory = path.join(root, name, "vm", "slots");
        const create = (slot: number) =>
          fs.makeDirectory(path.join(slotsDirectory, String(slot).padStart(5, "0")), {
            recursive: true,
          });
        return makeVmSlots({
          mapDirectory,
          slotsDirectory,
          unitLoaded: (unit) => Effect.sync(() => loaded.has(unit)),
        }).pipe(Effect.map((slots) => ({ slots, create })));
      };
      const app = yield* home("app");
      const prove = yield* home("prove");

      // Each slot is one uid: a second home never gets one the first holds.
      assert.equal(yield* app.slots.slotFor("app-vm", app.create), 0);
      assert.equal(
        yield* prove.slots.slotFor("prove-vm", prove.create, { unit: "f10-vm-prove.service" }),
        1,
      );
      assert.deepEqual([...(yield* app.slots.read)], [["app-vm", 0]]);
      assert.deepEqual([...(yield* prove.slots.read)], [["prove-vm", 1]]);
      const written = JSON.parse(yield* fs.readFileString(path.join(mapDirectory, SLOT_MAP_FILE)));
      assert.deepEqual(written.slots["prove-vm"], {
        slot: 1,
        slotsDirectory: path.join(root, "prove", "vm", "slots"),
        unit: "f10-vm-prove.service",
      });

      // Its folder gone while its unit still runs, the slot's uid is still that VM's.
      loaded.add("f10-vm-prove.service");
      yield* fs.remove(path.join(root, "prove"), { recursive: true });
      assert.equal(yield* app.slots.slotFor("app-vm-2", app.create), 2);
      // A T3 home deleted with its VMs (a finished vm:prove) leaves its slots to take.
      loaded.clear();
      assert.equal(yield* app.slots.slotFor("app-vm-3", app.create), 1);
      assert.equal(yield* app.slots.slotFor("app-vm", app.create), 0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("never reads an unreadable map as empty", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-slots-" });
      yield* fs.writeFileString(path.join(root, SLOT_MAP_FILE), "{");
      const slots = yield* makeVmSlots({ mapDirectory: root, slotsDirectory: root });
      const error = yield* Effect.flip(slots.slotFor("vm", () => Effect.void));
      assert.equal(error.reason, "unreadable");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
