/**
 * Where older F10 Code's jailer kept a user's VM disks, read only to copy one into the T3 home on
 * its thread's next start. `vm uninstall-jailer` removes them. Only the path layout is read: a
 * slot's directory (`slots/<slot>`, the slot named in the user's `slot-map`) or, from before
 * slots, `threads/<vm id>`.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { formatSlot } from "./vmLayout.ts";

export const LEGACY_JAILED_STATE_ROOT = "/var/lib/f10-vm";

/** Where the jailer kept every user's VMs; tests point it at a temporary directory. */
export const LegacyJailedStateRoot = Context.Reference<string>(
  "@t3tools/vm-firecracker/legacyJailer/LegacyJailedStateRoot",
  { defaultValue: () => LEGACY_JAILED_STATE_ROOT },
);

export const legacyJailedRoot = (stateRoot: string, uid: number) => `${stateRoot}/${uid}`;

const LegacySlotMap = Schema.fromJsonString(
  Schema.Struct({
    slots: Schema.Record(
      Schema.String,
      Schema.Union([Schema.Int, Schema.Struct({ slot: Schema.Int })]),
    ),
  }),
);
const decodeSlotMap = Schema.decodeUnknownEffect(LegacySlotMap);

/** The directory holding the jailed disk of VM `vmId`, when there is one. */
export const findLegacyJailedVm = Effect.fn("VmRuntime.findLegacyJailedVm")(function* (
  root: string,
  vmId: string,
  dataDisk: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const slot = yield* fs.readFileString(path.join(root, "slot-map", "slots.json")).pipe(
    Effect.flatMap(decodeSlotMap),
    Effect.map(({ slots }) => {
      const entry = slots[vmId];
      return entry === undefined ? undefined : typeof entry === "number" ? entry : entry.slot;
    }),
    Effect.orElseSucceed(() => undefined),
  );
  const candidates = [
    ...(slot === undefined || slot < 0 ? [] : [path.join(root, "slots", formatSlot(slot))]),
    path.join(root, "threads", vmId),
  ];
  for (const directory of candidates) {
    const found = yield* fs
      .exists(path.join(directory, dataDisk))
      .pipe(Effect.orElseSucceed(() => false));
    if (found) return Option.some(directory);
  }
  return Option.none<string>();
});
