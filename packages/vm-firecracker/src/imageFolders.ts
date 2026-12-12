/**
 * `<T3 home>/vm/images` holds one folder per image, named by its inputs hash, so servers of
 * different versions sharing a home each boot, download into and build only their own. A boot
 * marks its folder used; a sweep removes the folders no server uses any more.
 */
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { GUEST_IMAGE_FILES } from "./guestImage.ts";

/** Rewritten by each boot over the folder's image; a file's mtime, never an atime. */
export const IMAGE_USED_MARKER = "last-used";
export const IMAGE_FOLDER_IDLE = Duration.days(14);
/** The most recently used folders, kept however long they've been idle. */
export const KEPT_IMAGE_FOLDERS = 2;

const FOLDER_NAME = /^[0-9a-f]{64}$/u;
const REMOVING_PREFIX = ".removing-";
const FLAT_ASIDE = `${REMOVING_PREFIX}flat`;
// Thread directories hard-link these (Firecracker runs by path), so
// their link counts are the folder's reference count, as in the layer store.
const LINKED_FILES = ["rootfs.ext4", "vmlinux"] as const;
// Servers from before image folders keep their one image in `vm/images` itself.
const FLAT_FILES = [...GUEST_IMAGE_FILES.flatMap((name) => [name, `${name}.inputs`]), "build.log"];

/**
 * Records a boot over the image in `directory`, before the boot links any of its files. Fails
 * with NotFound once a sweep has taken the folder.
 */
export const markImageUsed = Effect.fn("imageFolders.markUsed")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = yield* Clock.currentTimeMillis;
  const marker = path.join(directory, IMAGE_USED_MARKER);
  yield* fs.writeFileString(marker, "");
  yield* fs.utimes(marker, now / 1000, now / 1000);
});

/**
 * Removes every image folder (and the flat image of older servers) unused for
 * {@link IMAGE_FOLDER_IDLE} that no thread directory links, except the
 * {@link KEPT_IMAGE_FOLDERS} most recently used. Servers sharing the home sweep it concurrently.
 */
export const sweepImageFolders = Effect.fn("imageFolders.sweep")(function* (input: {
  readonly root: string;
}) {
  const { root } = input;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = yield* Clock.currentTimeMillis;
  const idleMs = Duration.toMillis(IMAGE_FOLDER_IDLE);

  const modified = (file: string) =>
    fs.stat(file).pipe(
      Effect.map((info) => Option.getOrUndefined(info.mtime)?.getTime() ?? 0),
      Effect.orElseSucceed(() => 0),
    );
  // A folder's own mtime covers a build or download that just started in it.
  const lastUsed = Effect.fnUntraced(function* (files: ReadonlyArray<string>) {
    let newest = 0;
    for (const file of files) newest = Math.max(newest, yield* modified(file));
    return newest;
  });
  const folderFiles = (directory: string) =>
    fs
      .readDirectory(directory)
      .pipe(Effect.map((names) => [directory, ...names.map((name) => path.join(directory, name))]));
  const held = Effect.fnUntraced(function* (directory: string) {
    for (const name of LINKED_FILES) {
      const file = path.join(directory, name);
      const links = yield* fs.stat(file).pipe(
        Effect.map((info) => Option.getOrUndefined(info.nlink) ?? 1n),
        Effect.orElseSucceed(() => 1n),
      );
      if (links > 1n) return true;
    }
    return false;
  });
  const unused = Effect.fnUntraced(function* (directory: string, files: ReadonlyArray<string>) {
    return now - (yield* lastUsed(files)) > idleMs && !(yield* held(directory));
  });
  const free = (file: string) => fs.exists(file).pipe(Effect.map((exists) => !exists));

  // What was moved aside goes only if it is still unused there; otherwise it goes back where it
  // was, unless that name was taken meanwhile.
  const settle = Effect.fnUntraced(function* (aside: string, flat: boolean) {
    const files = yield* folderFiles(aside);
    // The flat image's folder was made by the move, so only its files say when it was used.
    if (yield* unused(aside, flat ? files.slice(1) : files)) {
      return yield* fs.remove(aside, { recursive: true });
    }
    if (!flat) {
      const original = path.join(root, path.basename(aside).slice(REMOVING_PREFIX.length));
      if (yield* free(original)) yield* fs.rename(aside, original);
      return;
    }
    for (const name of yield* fs.readDirectory(aside)) {
      const original = path.join(root, name);
      if (yield* free(original)) yield* fs.rename(path.join(aside, name), original);
    }
  });
  // Moved aside first: a boot marks its folder before linking from it, so one that marked or
  // linked before the move shows when it is checked again, and one after it finds no folder.
  const removeFolder = Effect.fnUntraced(function* (directory: string) {
    const aside = path.join(root, `${REMOVING_PREFIX}${path.basename(directory)}`);
    yield* fs.rename(directory, aside);
    yield* settle(aside, false);
  });
  // Older servers don't mark theirs, so only a link brings it back; one that boots after the
  // removal downloads it again.
  const removeFlat = Effect.fnUntraced(function* (files: ReadonlyArray<string>) {
    const aside = path.join(root, FLAT_ASIDE);
    // Fails while another sweep holds it.
    yield* fs.makeDirectory(aside);
    for (const file of files) {
      yield* fs.rename(file, path.join(aside, path.basename(file))).pipe(Effect.ignore);
    }
    yield* settle(aside, true);
  });

  const names = yield* fs.readDirectory(root);
  // Left by a sweep that stopped before settling it, or being settled by another sweep now:
  // settling it again decides the same way.
  for (const name of names.filter((entry) => entry.startsWith(REMOVING_PREFIX))) {
    yield* settle(path.join(root, name), name === FLAT_ASIDE).pipe(Effect.ignore);
  }
  const candidates: Array<{ readonly lastUsed: number; readonly remove: Effect.Effect<void> }> = [];
  for (const name of names.filter((entry) => FOLDER_NAME.test(entry))) {
    const directory = path.join(root, name);
    const files = yield* folderFiles(directory).pipe(Effect.option);
    if (Option.isNone(files)) continue;
    candidates.push({
      lastUsed: yield* lastUsed(files.value),
      remove: Effect.gen(function* () {
        if (yield* unused(directory, files.value)) yield* removeFolder(directory);
      }).pipe(Effect.ignore),
    });
  }
  const flat = FLAT_FILES.filter((name) => names.includes(name)).map((name) =>
    path.join(root, name),
  );
  if (flat.length > 0) {
    candidates.push({
      lastUsed: yield* lastUsed(flat),
      remove: Effect.gen(function* () {
        if (yield* unused(root, flat)) yield* removeFlat(flat);
      }).pipe(Effect.ignore),
    });
  }
  const byRecentUse = candidates.toSorted((a, b) => b.lastUsed - a.lastUsed);
  for (const candidate of byRecentUse.slice(KEPT_IMAGE_FOLDERS)) yield* candidate.remove;
});
