// @effect-diagnostics nodeBuiltinImport:off - gating checks the host's squashfs tools once, before any Effect runs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { makeUserConfigDrives, selectUserConfig } from "./claudeUserConfig.ts";

const HOST_PATH = process.env.PATH ?? "/usr/bin:/bin";
const hasSquashfsTools = ["mksquashfs", "unsquashfs"].every((name) =>
  HOST_PATH.split(":").some((directory) => {
    try {
      NodeFS.accessSync(NodePath.join(directory, name), NodeFS.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }),
);

/** A host Claude config folder beside a secret outside it. */
const makeConfig = Effect.fn(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "claude-user-config-test-" });
  const config = path.join(base, ".claude");
  const write = (relative: string, content: string) =>
    fs
      .makeDirectory(path.dirname(path.join(config, relative)), { recursive: true })
      .pipe(Effect.andThen(fs.writeFileString(path.join(config, relative), content)));
  yield* fs.writeFileString(path.join(base, "id_ed25519"), "private key\n");
  yield* write("CLAUDE.md", "Be brief.\n");
  yield* write(
    "settings.json",
    JSON.stringify({
      env: { API_TOKEN: "secret" },
      hooks: { Stop: [] },
      enabledPlugins: { "tool@market": true, "off@market": false, "project@market": true },
    }),
  );
  yield* write(".credentials.json", "{}\n");
  yield* write("history.jsonl", "{}\n");
  yield* write("projects/-home/session.jsonl", "{}\n");
  yield* write("skills/review/SKILL.md", "---\nname: review\n---\n");
  yield* write("skills/review/run.sh", "#!/bin/sh\n");
  yield* fs.chmod(path.join(config, "skills/review/run.sh"), 0o755);
  yield* write("skills/shared.md", "shared\n");
  // Within its own skill, a link is followed; out of it, never, not even into another skill.
  yield* fs.symlink(
    path.join(config, "skills/review/SKILL.md"),
    path.join(config, "skills/review/again.md"),
  );
  yield* fs.symlink(
    path.join(config, "skills/shared.md"),
    path.join(config, "skills/review/shared.md"),
  );
  yield* fs.symlink(
    path.join(config, "skills/review/gone"),
    path.join(config, "skills/review/dangling"),
  );
  yield* write("skills/review/.git/config", "[http] extraheader = token\n");
  yield* fs.symlink(path.join(base, "id_ed25519"), path.join(config, "skills/review/key"));
  yield* fs.symlink(path.join(config, ".credentials.json"), path.join(config, "skills/creds"));
  const plugin = (id: string) => path.join(config, "plugins/cache/market", id, "1.0.0");
  for (const id of ["tool", "off", "project"]) {
    yield* write(`plugins/cache/market/${id}/1.0.0/.claude-plugin/plugin.json`, `{"name":"${id}"}`);
  }
  yield* write("plugins/cache/market/tool/1.0.0/.in_use/4242", "{}\n");
  yield* write("plugins/data/tool-market/token", "plugin data\n");
  yield* write(
    "plugins/installed_plugins.json",
    JSON.stringify({
      version: 2,
      plugins: {
        "tool@market": [{ scope: "user", installPath: plugin("tool") }],
        "off@market": [{ scope: "user", installPath: plugin("off") }],
        "project@market": [{ scope: "project", projectPath: base, installPath: plugin("project") }],
      },
    }),
  );
  return { base, config, write };
});

describe("claudeUserConfig", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect(
      "takes CLAUDE.md, skills and the user's enabled plugins, and nothing a link leads out to",
      () =>
        Effect.gen(function* () {
          const { config } = yield* makeConfig();
          const selection = yield* selectUserConfig(config);

          assert.deepStrictEqual(
            selection.files.map((file) => [file.target, file.executable]),
            [
              ["CLAUDE.md", false],
              ["plugins/tool@market/.claude-plugin/plugin.json", false],
              ["skills/review/SKILL.md", false],
              ["skills/review/again.md", false],
              ["skills/review/run.sh", true],
              ["skills/shared.md", false],
            ],
          );
          assert.deepStrictEqual(
            selection.skipped.map((skip) => [skip.path, skip.reason]),
            [
              ["skills/creds", "link-outside"],
              ["skills/review/.git", "denied"],
              ["skills/review/dangling", "unreadable"],
              ["skills/review/key", "link-outside"],
              ["skills/review/shared.md", "link-outside"],
              ["plugins/cache/market/tool/1.0.0/.in_use", "denied"],
            ],
          );
        }).pipe(Effect.scoped),
    );

    it.effect(
      "takes nothing of the rest of the folder through a linked skills or plugins root",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { config } = yield* makeConfig();
          for (const name of ["skills", "plugins"]) {
            yield* fs.remove(path.join(config, name), { recursive: true });
            yield* fs.symlink(".", path.join(config, name));
          }
          const selection = yield* selectUserConfig(config);

          assert.deepStrictEqual(
            selection.files.map((file) => file.target),
            ["CLAUDE.md"],
          );
          assert.deepStrictEqual(
            selection.skipped.map((skip) => [skip.path, skip.reason]),
            [
              ["skills", "link-outside"],
              ["plugins", "link-outside"],
            ],
          );
        }).pipe(Effect.scoped),
    );

    it.effect("leaves out whole skills past the size and file caps", () =>
      Effect.gen(function* () {
        const { config, write } = yield* makeConfig();
        yield* write("skills/huge/data.bin", "x".repeat(4096));
        yield* write("skills/many/a.md", "a");
        yield* write("skills/many/b.md", "b");
        const bySize = yield* selectUserConfig(config, { maxBytes: 1024 });
        assert.deepInclude(bySize.skipped, { path: "skills/huge", reason: "too-large" });
        assert.isFalse(bySize.files.some((file) => file.target.startsWith("skills/huge/")));

        const byCount = yield* selectUserConfig(config, { maxFiles: 3 });
        assert.deepInclude(byCount.skipped, { path: "skills/many", reason: "too-large" });
      }).pipe(Effect.scoped),
    );

    it.effect.runIf(hasSquashfsTools)(
      "names a drive by its files, so a change makes a new one the guest can read",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const { base, config, write } = yield* makeConfig();
          const drives = yield* makeUserConfigDrives({
            directory: path.join(base, "store"),
            searchPath: HOST_PATH,
          });

          const drive = yield* drives.ensure(config);
          assert.isDefined(drive);
          assert.equal(yield* drives.ensure(config), drive);
          const listing = yield* spawner.string(
            ChildProcess.make("unsquashfs", ["-lln", drive ?? ""]),
          );
          assert.match(listing, /^-rw-r--r-- 0\/0 .* squashfs-root\/CLAUDE\.md$/mu);
          assert.match(listing, /^-rwxr-xr-x 0\/0 .* squashfs-root\/skills\/review\/run\.sh$/mu);
          assert.notMatch(listing, /settings\.json|credentials|history|projects|id_ed25519/u);

          yield* write("CLAUDE.md", "Be thorough.\n");
          const changed = yield* drives.ensure(config);
          assert.notEqual(changed, drive);
          assert.deepStrictEqual(
            (yield* fs.readDirectory(path.join(base, "store"))).toSorted(),
            [path.basename(drive ?? ""), path.basename(changed ?? "")].toSorted(),
          );

          const empty = path.join(base, "empty");
          yield* fs.makeDirectory(empty);
          assert.isUndefined(yield* drives.ensure(empty));
        }).pipe(Effect.scoped),
    );
  });
});
