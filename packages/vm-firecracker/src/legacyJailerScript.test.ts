// @effect-diagnostics nodeBuiltinImport:off - the script runs under /bin/sh synchronously.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { jailerScriptUser, renderUninstallJailerScript } from "./legacyJailerScript.ts";

const user = { name: "isabella", uid: 1000, gid: 1001 };
/** `sh -n`: the shell parses the script without running any of it. */
const parses = (script: string) =>
  NodeChildProcess.spawnSync("/bin/sh", ["-n"], { input: script, encoding: "utf8" }).status === 0;

describe("the jailer's removal printed for sudo sh", () => {
  it("is printed only for an account it can name safely, never root", () => {
    assert.deepEqual(jailerScriptUser(user), user);
    assert.isUndefined(jailerScriptUser({ ...user, name: "root" }));
    assert.isUndefined(jailerScriptUser({ ...user, uid: 0 }));
    assert.isUndefined(jailerScriptUser({ ...user, gid: 0 }));
    assert.isUndefined(jailerScriptUser({ ...user, name: "machine$" }));
    assert.isUndefined(jailerScriptUser({ ...user, name: "-rf" }));
  });

  it("drops the user's subid reservation under shadow-utils' lock, keeping the file's mode", () => {
    const script = renderUninstallJailerScript(user);
    const from = script.indexOf("# shadow-utils' lock on");
    const helpers = script.slice(
      from,
      script.indexOf("\n}\n", script.indexOf("drop_subids() {")) + 3,
    );
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-subids-"));
    try {
      const file = NodePath.join(directory, "subuid");
      NodeFS.writeFileSync(file, "isabella:100000:65536\nf10-vm-isabella:1879100000:100000\n", {
        mode: 0o640,
      });
      const run = NodeChildProcess.spawnSync(
        "/bin/sh",
        [
          "-c",
          `set -eu\nuser=isabella\nfail() { echo "$1" >&2; exit 1; }\n${helpers}drop_subids "$1"`,
          "sh",
          file,
        ],
        { encoding: "utf8" },
      );
      assert.equal(run.status, 0, run.stderr);
      assert.equal(NodeFS.readFileSync(file, "utf8"), "isabella:100000:65536\n");
      assert.equal(NodeFS.statSync(file).mode & 0o777, 0o640);
      assert.deepEqual(NodeFS.readdirSync(directory), ["subuid"]);
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("removes the polkit rule first, the user's data as the user, and leaves the launcher", () => {
    const script = renderUninstallJailerScript(user);
    const rule = script.indexOf("rm -f -- /etc/polkit-1/rules.d/50-f10-vm-1000.rules");
    const marker = script.indexOf('rm -f -- "$root/VERSION"');
    const clean = script.indexOf("systemctl clean --what=state");
    const unit = script.indexOf("rm -f -- /etc/systemd/system/f10-vm-1000@.service");
    const subids = script.indexOf("drop_subids /etc/subuid\n");
    assert.isAbove(rule, 0);
    assert.isAbove(marker, rule);
    // systemd cleans a slot its VM left files in only while the template is there.
    assert.isAbove(clean, marker);
    assert.isAbove(unit, clean);
    assert.isAbove(subids, unit);
    assert.isBelow(script.indexOf("list-units"), rule);
    // A VM started between the check and the rule's removal is stopped before anything goes.
    const stop = script.indexOf("systemctl stop 'f10-vm-1000@*.service'");
    assert.isAbove(stop, rule);
    assert.isBelow(stop, marker);
    // Without --yes or --keep-data it refuses, pointing at the copy a VM's next start makes.
    assert.isBelow(script.indexOf("Start each VM thread"), rule);
    assert.isAbove(
      script.indexOf(
        '/usr/sbin/runuser -u "$user" -- /usr/bin/find "$@" -xdev -mindepth 1 -delete',
      ),
      marker,
    );
    for (const file of ["jailer", "firecracker", "VERSION", "f10-vm.cil"]) {
      assert.include(script, `/usr/libexec/f10-vm/${file} `);
    }
    // The launcher's root install shares the folder.
    assert.notInclude(script, "f10-vm-launch");
    assert.notInclude(script, "apparmor");
    assert.notMatch(script, /rm -rf -- "\$libexec"/u);
    assert.include(script, '/usr/bin/rmdir -- "$libexec" 2>/dev/null || :');
    if (NodeFS.existsSync("/bin/sh")) assert.isTrue(parses(script));
  });
});
