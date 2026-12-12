// @effect-diagnostics nodeBuiltinImport:off - Effect's Digest has no streaming hash, and a drive's files are hashed one by one.
/**
 * User config drives: a read-only squashfs of the user's `CLAUDE.md`, skills and plugins for a
 * VM's Claude, named by its files' hash, beside the Claude drives. Nothing else of the config
 * folder crosses: no settings, credentials, history or sessions.
 */
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { findHostTool } from "./availability.ts";
import { runImageCommand } from "./guestImage.ts";

/** Past these, whole skills and plugins are left out, so a stray large tree can't stall boots. */
export const USER_CONFIG_MAX_BYTES = 256 * 1024 ** 2;
export const USER_CONFIG_MAX_FILES = 20_000;

const DRIVE_SUFFIX = ".user-config";
// Claude drives' sweep removes `.build-*` directories left for an hour, which covers these too.
const BUILD_PREFIX = ".build-user-config-";
// A drive no thread links and no boot of this server picked lately is made again when needed.
const UNUSED_DRIVE_AGE = Duration.days(1);
const quiet = () => Effect.void;
// Never copied, wherever they turn up: Claude's own state and secrets, and Git's (tokens in
// `.git/config`, and size). Claude marks each plugin `.in_use/<pid>` per session: copied, every
// session starting on the host would change the drive and cold-boot every hibernated VM.
const DENIED_NAMES = new Set([
  ".in_use",
  ".credentials.json",
  "settings.json",
  "settings.local.json",
  "history.jsonl",
  ".git",
]);

export interface UserConfigFile {
  readonly source: string;
  /** Its path on the drive. */
  readonly target: string;
  readonly executable: boolean;
  readonly size: number;
  /** Inode, size and mtime: what a boot compares to skip reading the files again. */
  readonly stamp: string;
}

export interface UserConfigSkip {
  /** Relative to the config folder. */
  readonly path: string;
  readonly reason: "link-outside" | "denied" | "special-file" | "unreadable" | "too-large";
}

export interface UserConfigSelection {
  readonly files: ReadonlyArray<UserConfigFile>;
  readonly skipped: ReadonlyArray<UserConfigSkip>;
}

const EnabledPlugins = Schema.fromJsonString(
  Schema.Struct({
    enabledPlugins: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);
const InstalledPlugins = Schema.fromJsonString(
  Schema.Struct({
    plugins: Schema.Record(
      Schema.String,
      Schema.Array(
        Schema.Struct({
          scope: Schema.optional(Schema.String),
          installPath: Schema.optional(Schema.String),
        }),
      ),
    ),
  }),
);

/**
 * `CLAUDE.md`, each skill in `skills/`, and the user-scope plugins `settings.json`'s
 * `enabledPlugins` turns on (all it reads of that file). A link is followed only within its own
 * skill or plugin, and nothing else of the folder is taken however it is reached.
 */
export const selectUserConfig = Effect.fn("claudeUserConfig.select")(function* (
  configDir: string,
  limits: { readonly maxBytes?: number; readonly maxFiles?: number } = {},
) {
  const maxBytes = limits.maxBytes ?? USER_CONFIG_MAX_BYTES;
  const maxFiles = limits.maxFiles ?? USER_CONFIG_MAX_FILES;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files: Array<UserConfigFile> = [];
  const skipped: Array<UserConfigSkip> = [];
  const rootFound = yield* fs.realPath(configDir).pipe(Effect.option);
  if (Option.isNone(rootFound)) return { files, skipped } satisfies UserConfigSelection;
  const root = rootFound.value;
  const relative = (file: string) => path.relative(configDir, file) || ".";
  const inside = (boundary: string, real: string) => real.startsWith(`${boundary}${path.sep}`);
  const within = (boundary: string, real: string) => real === boundary || inside(boundary, real);
  /** Whether a real path is one of the three things that cross, however a link reached it. */
  const allowed = (real: string) => {
    if (!inside(root, real)) return false;
    const parts = path.relative(root, real).split(path.sep);
    if (parts.some((part) => DENIED_NAMES.has(part))) return false;
    if (parts[0] === "CLAUDE.md") return parts.length === 1;
    if (parts[0] === "skills") return parts.length >= 2;
    // Install folders, never plugins' own data or Claude's plugin registry files.
    return parts[0] === "plugins" && parts.length >= 3 && parts[1] !== "data";
  };
  let total = 0;
  let count = 0;

  /** A skill's or plugin's files, within `boundary`; what it can't take goes to `skipped`. */
  const collect = Effect.fn("claudeUserConfig.collect")(function* (
    from: string,
    target: string,
    boundary: string,
  ) {
    const unit: Array<UserConfigFile> = [];
    const visited = new Set<string>();
    const skip = (current: string, reason: UserConfigSkip["reason"]) =>
      Effect.sync(() => skipped.push({ path: relative(current), reason }));
    // Untraced: one call per file of the tree.
    const walk: (current: string, to: string) => Effect.Effect<void> = Effect.fnUntraced(
      function* (current: string, to: string) {
        if (DENIED_NAMES.has(path.basename(current))) return yield* skip(current, "denied");
        let info = yield* fs.lstat(current);
        let real = current;
        if (info.type === "SymbolicLink") {
          real = yield* fs.realPath(current);
          if (!within(boundary, real)) return yield* skip(current, "link-outside");
          info = yield* fs.stat(real);
        }
        if (!allowed(real)) return yield* skip(current, "denied");
        if (info.type === "File") {
          unit.push({
            source: real,
            target: to,
            executable: (info.mode & 0o111) !== 0,
            size: Number(info.size),
            stamp: `${Option.getOrUndefined(info.ino)} ${info.size} ${Option.getOrUndefined(info.mtime)?.getTime()}`,
          });
        } else if (info.type === "Directory") {
          if (visited.has(real)) return;
          visited.add(real);
          for (const name of (yield* fs.readDirectory(real)).toSorted()) {
            yield* walk(path.join(current, name), path.join(to, name));
          }
        } else {
          yield* skip(current, "special-file");
        }
      },
      // A dangling link or an unreadable entry costs only itself.
      (effect, current) => effect.pipe(Effect.catch(() => skip(current, "unreadable"))),
    );
    yield* walk(from, target);
    return unit;
  });

  const add = Effect.fn("claudeUserConfig.add")(function* (
    from: string,
    target: string,
    boundary: string,
  ) {
    const unit = yield* collect(from, target, boundary);
    const size = unit.reduce((sum, file) => sum + file.size, 0);
    if (total + size > maxBytes || count + unit.length > maxFiles) {
      skipped.push({ path: relative(from), reason: "too-large" });
      return;
    }
    total += size;
    count += unit.length;
    files.push(...unit);
  });

  /** `name`'s real path when it is that very folder of the config folder, not a link elsewhere. */
  const ownFolder = (name: string) =>
    fs.realPath(path.join(configDir, name)).pipe(
      Effect.option,
      Effect.map((real) => Option.filter(real, (found) => found === path.join(root, name))),
    );
  const exists = (file: string) => fs.lstat(file).pipe(Effect.option, Effect.map(Option.isSome));

  const claudeMd = path.join(root, "CLAUDE.md");
  const claudeMdType = yield* fs.lstat(claudeMd).pipe(
    Effect.map((info) => info.type),
    Effect.orElseSucceed(() => undefined),
  );
  if (claudeMdType === "File") yield* add(claudeMd, "CLAUDE.md", claudeMd);
  else if (claudeMdType !== undefined) skipped.push({ path: "CLAUDE.md", reason: "link-outside" });

  const skills = yield* ownFolder("skills");
  if (Option.isSome(skills)) {
    const names = yield* fs
      .readDirectory(skills.value)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const name of names.toSorted()) {
      const entry = path.join(skills.value, name);
      const real = yield* fs.realPath(entry).pipe(Effect.option);
      if (Option.isNone(real)) skipped.push({ path: relative(entry), reason: "unreadable" });
      else if (!inside(skills.value, real.value)) {
        skipped.push({ path: relative(entry), reason: "link-outside" });
      } else yield* add(entry, path.join("skills", name), real.value);
    }
  } else if (yield* exists(path.join(configDir, "skills"))) {
    skipped.push({ path: "skills", reason: "link-outside" });
  }

  const plugins = yield* ownFolder("plugins");
  if (Option.isSome(plugins)) {
    const enabled = yield* fs.readFileString(path.join(root, "settings.json")).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(EnabledPlugins)),
      // Never log why: the file holds env values and the error would quote it.
      Effect.map((settings) => settings.enabledPlugins ?? {}),
      Effect.orElseSucceed((): Readonly<Record<string, unknown>> => ({})),
    );
    const installed = yield* fs
      .readFileString(path.join(plugins.value, "installed_plugins.json"))
      .pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(InstalledPlugins)),
        Effect.map((file) => file.plugins),
        Effect.orElseSucceed(() => ({})),
      );
    for (const [id, installs] of Object.entries(installed).toSorted(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      if (enabled[id] !== true) continue;
      const install = installs.find((entry) => entry.scope === "user");
      const name = id.replace(/[^\w.@-]/gu, "_");
      if (install?.installPath === undefined || /^\.+$/u.test(name)) continue;
      const folder = yield* fs.realPath(install.installPath).pipe(
        Effect.filterOrFail((real) => inside(plugins.value, real) && allowed(real)),
        Effect.option,
      );
      if (Option.isNone(folder)) {
        skipped.push({ path: relative(install.installPath), reason: "link-outside" });
        continue;
      }
      yield* add(folder.value, path.join("plugins", name), folder.value);
    }
  } else if (yield* exists(path.join(configDir, "plugins"))) {
    skipped.push({ path: "plugins", reason: "link-outside" });
  }
  files.sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
  return { files, skipped } satisfies UserConfigSelection;
});

export class UserConfigDriveError extends Schema.TaggedError<UserConfigDriveError>()(
  "UserConfigDriveError",
  {
    step: Schema.Literals(["squash", "store"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Making the VM's user config drive failed at ${this.step}.`;
  }
}

export const makeUserConfigDrives = Effect.fnUntraced(function* (options: {
  /** `<T3 home>/vm/claude`, beside the Claude drives. */
  readonly directory: string;
  readonly searchPath: string | undefined;
}) {
  const { directory } = options;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lock = Semaphore.makeUnsafe(1);
  // Drives this server's boots picked, which a sweep keeps.
  const current = new Set<string>();
  // Per config folder, the files' stamps and the drive made of them, so an unchanged folder is
  // not read again at each boot.
  const lastDrives = new Map<string, { readonly stamps: string; readonly drive: string }>();

  /** The files' hash, copying them into `contents` on the way when given. */
  const hashFiles = Effect.fnUntraced(function* (
    files: ReadonlyArray<UserConfigFile>,
    contents?: string,
  ) {
    const hash = NodeCrypto.createHash("sha256");
    const made = new Set<string>();
    const unreadable: Array<string> = [];
    for (const file of files) {
      const read = yield* fs.readFile(file.source).pipe(Effect.option);
      if (Option.isNone(read)) {
        unreadable.push(file.target);
        continue;
      }
      const bytes = read.value;
      hash.update(`${file.target}\0${file.executable ? 1 : 0}\0${bytes.length}\0`);
      hash.update(bytes);
      if (contents === undefined) continue;
      const target = path.join(contents, file.target);
      const parents: Array<string> = [];
      for (let parent = path.dirname(target); parent !== contents; parent = path.dirname(parent)) {
        parents.unshift(parent);
      }
      for (const parent of parents) {
        if (made.has(parent)) continue;
        yield* fs.makeDirectory(parent).pipe(Effect.andThen(fs.chmod(parent, 0o755)));
        made.add(parent);
      }
      // Explicit modes: the drive is all root's, so the guest's agent reads it as others.
      const mode = file.executable ? 0o755 : 0o644;
      yield* fs.writeFile(target, bytes).pipe(Effect.andThen(fs.chmod(target, mode)));
    }
    return { hash: hash.digest("hex").slice(0, 16), unreadable };
  });

  const driveFile = (hash: string) => path.join(directory, `${hash}${DRIVE_SUFFIX}`);

  const build = Effect.fn("UserConfigDrives.build")(function* (
    files: ReadonlyArray<UserConfigFile>,
  ) {
    const fail = (step: UserConfigDriveError["step"]) => (cause: unknown) =>
      new UserConfigDriveError({ step, cause });
    const mksquashfs = yield* findHostTool("mksquashfs", options.searchPath);
    if (mksquashfs === undefined) return yield* fail("squash")("mksquashfs is not on PATH");
    const staging = yield* fs
      .makeDirectory(directory, { recursive: true, mode: 0o700 })
      .pipe(
        Effect.andThen(fs.makeTempDirectoryScoped({ directory, prefix: BUILD_PREFIX })),
        Effect.mapError(fail("store")),
      );
    // The drive's root directory becomes /opt/claude-user.
    const contents = path.join(staging, "user-config");
    yield* fs
      .makeDirectory(contents)
      .pipe(Effect.andThen(fs.chmod(contents, 0o755)), Effect.mapError(fail("store")));
    // Named by what was copied, so a file changed since the first hash can't misname the drive.
    const { hash } = yield* hashFiles(files, contents).pipe(Effect.mapError(fail("store")));
    const drive = path.join(staging, `drive${DRIVE_SUFFIX}`);
    yield* runImageCommand(quiet, mksquashfs, [
      contents,
      drive,
      "-noappend",
      "-no-xattrs",
      "-no-progress",
      "-all-root",
    ]).pipe(Effect.mapError(fail("squash")));
    yield* fs
      .chmod(drive, 0o444)
      .pipe(Effect.andThen(fs.rename(drive, driveFile(hash))), Effect.mapError(fail("store")));
    return driveFile(hash);
  }, Effect.scoped);

  /** Removes drives no thread links and no boot of this server picked, once they are old. */
  const sweep = Effect.fn("UserConfigDrives.sweep")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const names = yield* fs
      .readDirectory(directory)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const name of names) {
      const file = path.join(directory, name);
      if (!name.endsWith(DRIVE_SUFFIX) || current.has(file)) continue;
      yield* fs.stat(file).pipe(
        Effect.flatMap((info) => {
          const modified = Option.getOrUndefined(info.mtime)?.getTime() ?? now;
          const unused =
            Option.getOrUndefined(info.nlink) === 1n &&
            now - modified > Duration.toMillis(UNUSED_DRIVE_AGE);
          return unused ? fs.remove(file) : Effect.void;
        }),
        Effect.ignore,
      );
    }
  });

  const ensure = Effect.fn("UserConfigDrives.ensure")(function* (configDir: string) {
    const selection = yield* selectUserConfig(configDir);
    if (selection.files.length === 0) return undefined;
    const stamps = selection.files
      .map((file) => `${file.target}\0${file.source}\0${file.executable}\0${file.stamp}`)
      .join("\n");
    const previous = lastDrives.get(configDir);
    if (
      previous?.stamps === stamps &&
      (yield* fs.exists(previous.drive).pipe(Effect.orElseSucceed(() => false)))
    ) {
      return previous.drive;
    }
    for (const skip of selection.skipped) {
      yield* Effect.logInfo("Left part of the user's Claude config out of VMs", {
        configDir,
        ...skip,
      });
    }
    const { hash, unreadable } = yield* hashFiles(selection.files).pipe(
      Effect.mapError((cause) => new UserConfigDriveError({ step: "store", cause })),
    );
    for (const target of unreadable) {
      yield* Effect.logInfo("Left part of the user's Claude config out of VMs", {
        configDir,
        path: target,
        reason: "unreadable",
      });
    }
    const existing = driveFile(hash);
    const found = yield* fs.exists(existing).pipe(Effect.orElseSucceed(() => false));
    const drive = found ? existing : yield* build(selection.files);
    current.add(drive);
    lastDrives.set(configDir, { stamps, drive });
    if (!found) yield* sweep();
    return drive;
  });

  return {
    /**
     * The drive for `configDir`'s user config as it is now, made first when it changed; undefined
     * when there is nothing to hand the guest.
     */
    ensure: (configDir: string) => Semaphore.withPermit(lock, ensure(configDir)),
  };
});
