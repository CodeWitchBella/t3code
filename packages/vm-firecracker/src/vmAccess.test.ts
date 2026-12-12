// @effect-diagnostics nodeBuiltinImport:off - gating checks the host's setfacl once, before any Effect runs.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { grantSpec, makeVmAccess, restrictRunSpec, revokeSpec, type VmFiles } from "./vmAccess.ts";

const hasAclTools = ["/usr/bin/setfacl", "/usr/bin/getfacl"].every((tool) =>
  NodeFS.existsSync(tool),
);

const slot = "/home/user/.f10/vm/slots/00042";
const files: VmFiles = {
  directory: slot,
  hibernation: `${slot}/hibernation`,
  readWrite: [`${slot}/data.ext4`, `${slot}/serial.log`, `${slot}/hibernation/memory`],
  run: `${slot}/run`,
};
const ids = { owner: 1000, vmUid: 1879100042 };
const runDefaults = [
  "default:user::rwx",
  "default:user:1000:rwx",
  "default:user:1879100042:rwx",
  "default:group::---",
  "default:mask::rwx",
  "default:other::---",
];
const spec = (acls: ReadonlyArray<readonly [string, ReadonlyArray<string>]>) =>
  acls.map(([file, entries]) => `# file: ${file}\n${entries.join("\n")}\n\n`).join("");

describe("vmAccess", () => {
  it("grants the VM's uid its directory, its existing files and binding in run/", () => {
    const existing = [`${slot}/data.ext4`, `${slot}/serial.log`, `${slot}/run`];
    assert.equal(
      grantSpec(files, existing, ids),
      spec([
        [slot, ["user::rwx", "user:1879100042:--x", "group::---", "mask::--x", "other::---"]],
        [
          `${slot}/data.ext4`,
          ["user::rw-", "user:1879100042:rw-", "group::---", "mask::rw-", "other::---"],
        ],
        [
          `${slot}/serial.log`,
          ["user::rw-", "user:1879100042:rw-", "group::---", "mask::rw-", "other::---"],
        ],
        [
          `${slot}/run`,
          [
            "user::rwx",
            "user:1879100042:rwx",
            "group::---",
            "mask::rwx",
            "other::---",
            ...runDefaults,
          ],
        ],
      ]),
    );
    // A snapshot's files, once the guest runs: run/ keeps its restriction.
    const snapshot = grantSpec(
      files,
      [`${slot}/hibernation`, `${slot}/hibernation/memory`, `${slot}/run`],
      ids,
      "keep",
    );
    assert.include(snapshot, `# file: ${slot}/hibernation\nuser::rwx\nuser:1879100042:--x\n`);
    assert.include(
      snapshot,
      `# file: ${slot}/hibernation/memory\nuser::rw-\nuser:1879100042:rw-\n`,
    );
    assert.notInclude(snapshot, `# file: ${slot}/run\n`);
  });

  it("leaves the VM's uid no way to add or swap a socket once both are bound", () => {
    assert.equal(
      restrictRunSpec(`${slot}/run`, ids),
      spec([
        [
          `${slot}/run`,
          [
            "user::rwx",
            "user:1879100042:r-x",
            "group::---",
            "mask::r-x",
            "other::---",
            ...runDefaults,
          ],
        ],
      ]),
    );
  });

  it("revokes every entry, run/'s default ACL too, and keeps the group out of the slot", () => {
    assert.equal(
      revokeSpec(files, [`${slot}/hibernation`, `${slot}/run`, `${slot}/data.ext4`]),
      spec([
        [slot, ["user::rwx", "group::---", "other::---", "mask::---"]],
        [`${slot}/hibernation`, ["user::rwx", "group::---", "other::---"]],
        [`${slot}/run`, ["user::rwx", "group::---", "other::---"]],
        [`${slot}/data.ext4`, ["user::rw-", "group::---", "other::---"]],
      ]),
    );
  });

  it("quotes a path as getfacl does", () => {
    const quoted = revokeSpec({ ...files, directory: "/tmp/a b\\c\nd", readWrite: [] }, []);
    assert.isTrue(quoted.startsWith("# file: /tmp/a\\040b\\134c\\012d\n"));
  });

  it.live.runIf(hasAclTools)("applies each step with the host's setfacl", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-access-" });
      const real: VmFiles = {
        directory,
        hibernation: path.join(directory, "hibernation"),
        readWrite: [path.join(directory, "data.ext4"), path.join(directory, "serial.log")],
        run: path.join(directory, "run"),
      };
      yield* fs.makeDirectory(real.run);
      yield* fs.writeFileString(path.join(directory, "data.ext4"), "");
      const acl = (file: string) => spawner.string(ChildProcess.make("getfacl", ["-cp", file]));
      const access = yield* makeVmAccess("/usr/bin/setfacl");
      const vm = { owner: process.getuid?.() ?? 1000, vmUid: 1879100042 };

      yield* access.grantVm(real, vm);
      assert.include(yield* acl(path.join(directory, "data.ext4")), "user:1879100042:rw-");
      assert.include(yield* acl(real.run), "default:user:1879100042:rwx");
      // Nothing bound there: the VM's uid keeps run/ until its sockets are checked.
      const refused = yield* Effect.flip(access.restrictRun(real.run, ["api.sock"], vm));
      assert.equal(refused.socket, path.join(real.run, "api.sock"));
      assert.include(yield* acl(real.run), "user:1879100042:rwx");

      yield* access.revokeVm(real);
      for (const file of [directory, real.run, path.join(directory, "data.ext4")]) {
        assert.notInclude(yield* acl(file), "1879100042");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
