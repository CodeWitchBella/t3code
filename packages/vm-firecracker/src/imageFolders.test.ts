import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { IMAGE_USED_MARKER, markImageUsed, sweepImageFolders } from "./imageFolders.ts";

const DAY_SECONDS = 24 * 60 * 60;

describe("image folders", () => {
  it.effect(
    "a sweep removes folders idle 14 days that no thread links, but keeps the two last used",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-image-folders-" });
        const root = path.join(home, "images");
        const threads = path.join(home, "threads");
        yield* fs.makeDirectory(root);
        yield* fs.makeDirectory(threads);
        yield* TestClock.adjust(Duration.days(60));
        const now = 60 * DAY_SECONDS;

        const image = Effect.fnUntraced(function* (directory: string, daysAgo: number) {
          yield* fs.makeDirectory(directory, { recursive: true });
          const at = now - daysAgo * DAY_SECONDS;
          for (const name of ["rootfs.ext4", "vmlinux", "firecracker", "rootfs.ext4.inputs"]) {
            yield* fs.writeFileString(path.join(directory, name), name);
            yield* fs.utimes(path.join(directory, name), at, at);
          }
          if (directory !== root) yield* fs.utimes(directory, at, at);
        });
        const folder = (letter: string) => path.join(root, letter.repeat(64));
        const sweep = sweepImageFolders({ root });
        yield* image(folder("a"), 1);
        // Idle, but one of the two last used.
        yield* image(folder("b"), 20);
        // Idle, and a thread directory links its root filesystem.
        yield* image(folder("c"), 40);
        yield* fs.link(path.join(folder("c"), "rootfs.ext4"), path.join(threads, "rootfs.ext4"));
        yield* image(folder("d"), 25);
        // A server from before image folders kept its image in the root itself.
        yield* image(root, 50);
        yield* fs.writeFileString(path.join(root, "unrelated"), "");
        // Moved aside by a sweep that stopped there: one still idle goes, one a boot marked comes back.
        yield* image(path.join(root, `.removing-${"f".repeat(64)}`), 35);
        yield* image(path.join(root, `.removing-${"8".repeat(64)}`), 35);
        yield* markImageUsed(path.join(root, `.removing-${"8".repeat(64)}`));

        yield* sweep;
        assert.deepEqual((yield* fs.readDirectory(root)).toSorted(), [
          "8".repeat(64),
          "a".repeat(64),
          "b".repeat(64),
          "c".repeat(64),
          "unrelated",
        ]);
        yield* fs.remove(folder("8"), { recursive: true });

        // A boot over c makes it one of the two last used, with a new folder; b no longer is.
        yield* image(folder("e"), 0);
        yield* markImageUsed(folder("c"));
        yield* fs.remove(path.join(threads, "rootfs.ext4"));
        yield* sweep;
        assert.deepEqual((yield* fs.readDirectory(root)).toSorted(), [
          "a".repeat(64),
          "c".repeat(64),
          "e".repeat(64),
          "unrelated",
        ]);
        assert.isTrue(yield* fs.exists(path.join(folder("c"), IMAGE_USED_MARKER)));

        // A boot over a folder a sweep took fails to mark it, so it never links from it.
        const marked = yield* Effect.flip(markImageUsed(folder("b")));
        assert.equal(marked.reason._tag, "NotFound");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
