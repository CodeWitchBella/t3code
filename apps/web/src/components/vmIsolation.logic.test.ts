import type { VmAvailability, VmState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveVmImageStatus,
  resolveVmIsolation,
  resolveVmIsolationLevel,
  resolveVmStatus,
  resolveVmWorkspaceOption,
} from "./vmIsolation.logic";

describe("resolveVmWorkspaceOption", () => {
  const ready = {
    availability: { available: true } satisfies VmAvailability,
    projectIsGitRepo: true,
    provider: { displayName: "Claude", supportsVmIsolation: true },
    multipleModels: false,
    selected: false,
  };

  it("hides VM where the server predates it or can never run one", () => {
    const never: ReadonlyArray<VmAvailability | undefined> = [
      undefined,
      { available: false, reason: "unsupported-platform" },
      { available: false, reason: "kvm-unavailable", detail: "/dev/kvm" },
    ];
    for (const availability of never) {
      expect(resolveVmWorkspaceOption({ ...ready, availability })).toBeNull();
    }
  });

  it("keeps a chosen VM on show, disabled, where the server can't run one", () => {
    // The send then refuses instead of quietly starting a host worktree.
    expect(
      resolveVmWorkspaceOption({
        ...ready,
        selected: true,
        availability: { available: false, reason: "kvm-unavailable" },
      }),
    ).toMatchObject({
      disabledReason: "VM threads need KVM, and /dev/kvm is not available on this server.",
    });
    expect(
      resolveVmWorkspaceOption({ ...ready, selected: true, availability: undefined }),
    ).toMatchObject({ disabledReason: "This server can't run VM threads." });
  });

  it.each([
    ["the server, project and provider can run one", {}, null],
    [
      "the root filesystem image is missing",
      { availability: { available: false, reason: "rootfs-missing", detail: "/vm/rootfs.ext4" } },
      "The VM root filesystem image is missing: /vm/rootfs.ext4. vp run vm:image builds it.",
    ],
    [
      "the project folder is not a repository",
      { projectIsGitRepo: false },
      "VM threads need the project folder to be a Git repository.",
    ],
    [
      "the provider can't run in a VM",
      { provider: { displayName: "Codex", supportsVmIsolation: false } },
      "Codex can't run VM threads.",
    ],
    [
      "the provider predates VM support",
      { provider: { displayName: "Codex" } },
      "Codex can't run VM threads.",
    ],
    [
      // VM starts refuse an image they can't update; a failed update is retried by the next one.
      "the image is out of date and can't be updated",
      { availability: { available: true, image: { status: "outdated", detail: "podman" } } },
      "The VM image is out of date, and updating it needs podman on this server.",
    ],
    [
      "the image is being updated",
      { availability: { available: true, image: { status: "updating" } } },
      null,
    ],
    [
      "the image isn't built and can't be",
      { availability: { available: true, image: { status: "missing", detail: "podman" } } },
      "The VM image isn't built yet, and building it needs podman on this server.",
    ],
    [
      "no isolation level can run",
      {
        availability: {
          available: true,
          isolation: { reason: "landlock-unavailable" },
        },
      },
      "This host's kernel has no Landlock, which every VM needs.",
    ],
    [
      "VMs run contained",
      { availability: { available: true, isolation: { level: "contained" } } },
      null,
    ],
    ["no provider is selected", { provider: null }, "The selected provider can't run VM threads."],
    [
      // Each model of a multiple-model send starts its own thread, and the send must not quietly
      // start them as host worktrees.
      "several models are selected",
      { multipleModels: true, selected: true },
      "VM threads start with one model. Choose a single model to send.",
    ],
  ] as const)("when %s, offers VM with its disabled reason", (_case, change, disabledReason) => {
    expect(resolveVmWorkspaceOption({ ...ready, ...change })?.disabledReason).toBe(disabledReason);
  });

  it("offers VM while the image isn't built, saying the first start builds it", () => {
    expect(
      resolveVmWorkspaceOption({
        ...ready,
        availability: { available: true, image: { status: "missing" } },
      }),
    ).toEqual({
      disabledReason: null,
      note: "The VM image isn't downloaded yet. Starting the first VM thread downloads it, which can take a few minutes.",
    });
  });
});

describe("resolveVmStatus", () => {
  it.each([
    [
      { status: "stopped", failure: { stage: "exited", message: "guest panicked" } },
      "Stopped unexpectedly",
    ],
    [{ status: "absent", failure: { stage: "disk", message: "no space" } }, "Failed to start"],
    // A boot clears the failure, so a live VM never shows one.
    [{ status: "starting", failure: { stage: "connect", message: "timed out" } }, "Starting"],
    [{ status: "stopped" }, "Stopped"],
    [{ status: "stopped", hibernated: true }, "Hibernated"],
    [{ status: "absent" }, "Not created"],
    [{ status: "absent", deleted: true }, "Deleted"],
  ] satisfies ReadonlyArray<readonly [VmState, string]>)("labels %j as %s", (state, label) => {
    expect(resolveVmStatus(state).label).toBe(label);
  });

  it("names no status until the server reports one", () => {
    expect(resolveVmStatus(undefined).label).toBeNull();
  });

  it("carries the server's failure message", () => {
    expect(
      resolveVmStatus({
        status: "stopped",
        failure: { stage: "exited", message: "guest panicked" },
      }).failure,
    ).toBe("guest panicked");
    expect(resolveVmStatus({ status: "running" }).failure).toBeNull();
  });

  it("says when a start waits for the VM image", () => {
    expect(resolveVmStatus({ status: "starting", waitingFor: "image" })).toMatchObject({
      label: "Downloading image",
      description:
        "Downloading the VM image first, which can take a few minutes. The VM starts once it's ready.",
    });
    expect(resolveVmStatus({ status: "starting", waitingFor: "setup" })).toMatchObject({
      label: "Running setup",
    });
  });
});

describe("resolveVmImageStatus", () => {
  it("says nothing while the image is current or the user's own", () => {
    expect(resolveVmImageStatus({ available: true })).toBeNull();
  });

  it("reports an update in progress as no problem, and a failed or blocked one as one", () => {
    expect(resolveVmImageStatus({ available: true, image: { status: "updating" } })).toEqual({
      message: "Updating the VM image. VMs start once it's ready.",
      problem: false,
      blocking: false,
    });
    expect(
      resolveVmImageStatus({
        available: true,
        image: {
          status: "failed",
          detail: "`podman` exited with code 125.",
          log: "/home/u/.f10/vm/images/abc/build.log",
        },
      }),
    ).toEqual({
      message:
        "Downloading the VM image failed: `podman` exited with code 125. /home/u/.f10/vm/images/abc/build.log has the details. Starting a VM tries again.",
      problem: true,
      blocking: false,
    });
    expect(
      resolveVmImageStatus({ available: true, image: { status: "outdated", detail: "podman" } }),
    ).toEqual({
      message: "The VM image is out of date, and updating it needs podman on this server.",
      problem: true,
      blocking: true,
    });
  });
});

describe("resolveVmIsolation", () => {
  it("shows the level, why it isn't higher, and the command that raises it", () => {
    const fixCommand =
      'sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 "$USER"';
    expect(
      resolveVmIsolation({ level: "contained", reason: "subids-missing", fixCommand }),
    ).toMatchObject({
      blocking: false,
      fixPrompt: "To isolate them, run this in a terminal on the server's host:",
      fixCommand,
    });
    expect(resolveVmIsolation({ level: "isolated" })).toMatchObject({
      reason: null,
      blocking: false,
      fixCommand: null,
    });
    expect(
      resolveVmIsolation({
        reason: "userns-unavailable",
        detail: "/dev/kvm isn't open to every user.",
        fixCommand: "install",
      }),
    ).toMatchObject({
      message: "VMs can't start on this server.",
      reason: "This host isn't set up for isolated VMs: /dev/kvm isn't open to every user.",
      fixPrompt: "To fix it, run this in a terminal on the server's host:",
      blocking: true,
    });
  });
});

describe("resolveVmIsolationLevel", () => {
  it("says how a VM is isolated, once it has a disk", () => {
    expect(resolveVmIsolationLevel({ status: "stopped", isolation: "isolated" })).toBe(
      "Isolated: runs as a user ID of its own, under Landlock.",
    );
    expect(resolveVmIsolationLevel({ status: "running", isolation: "contained" })).toBe(
      "Contained: runs as your user, sandboxed, under Landlock.",
    );
    // A stopped VM's next start picks its level.
    expect(resolveVmIsolationLevel({ status: "stopped" })).toBeNull();
  });
});
