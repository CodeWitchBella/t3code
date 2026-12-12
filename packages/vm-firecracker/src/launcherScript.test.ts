// @effect-diagnostics nodeBuiltinImport:off - the scripts are parsed by /bin/sh synchronously.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { assert, describe, it } from "@effect/vitest";

import { PINNED_FILES } from "./guestImage.ts";
import {
  LAUNCHER_PATH,
  LAUNCHER_UNINSTALL_PATH,
  renderInstallLauncherScript,
  renderKvmRule,
  renderLauncherProfile,
  renderUninstallLauncherScript,
} from "./launcherScript.ts";

/** `sh -n`: the shell parses the script without running any of it. */
const parses = (script: string) =>
  NodeChildProcess.spawnSync("/bin/sh", ["-n"], { input: script, encoding: "utf8" }).status === 0;

describe("the launcher setup printed for sudo sh", () => {
  it("installs the pinned launcher, checked before anything else is written", () => {
    const script = renderInstallLauncherScript();
    const { url, sha256 } = PINNED_FILES["f10-vm-launch"];
    assert.include(script, url);
    const check = script.indexOf(`${sha256}  $work/f10-vm-launch`);
    assert.isAbove(check, script.indexOf(url));
    for (const write of ["install -d -o 0", "put /etc/apparmor.d", "put /etc/udev"]) {
      assert.isAbove(script.indexOf(write), check, write);
    }
    // The profile grants user namespaces to the launcher's path only.
    assert.include(renderLauncherProfile(), `profile f10-vm-launch ${LAUNCHER_PATH} `);
    for (const content of [renderLauncherProfile(), renderKvmRule()]) {
      assert.include(script, `<<'F10_EOF'\n${content}F10_EOF\n`);
    }
    assert.include(
      script,
      `put ${LAUNCHER_UNINSTALL_PATH} 0644 <<'F10_EOF'\n${renderUninstallLauncherScript()}F10_EOF\n`,
    );
    if (NodeFS.existsSync("/bin/sh")) {
      assert.isTrue(parses(script));
      assert.isTrue(parses(renderUninstallLauncherScript()));
    }
  });
});
