import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { probeHost } from "./availability.ts";

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-availability-" });
  const images = path.join(baseDir, "vm", "images");
  const bin = path.join(baseDir, "bin");
  const kvm = path.join(baseDir, "kvm");
  const userManager = path.join(baseDir, "systemd-private");
  yield* fs.makeDirectory(images, { recursive: true });
  yield* fs.writeFileString(userManager, "");
  yield* fs.makeDirectory(bin);
  yield* fs.writeFileString(kvm, "");
  const writeExecutable = (file: string) =>
    fs.writeFileString(file, "#!/bin/sh\n").pipe(Effect.andThen(fs.chmod(file, 0o755)));
  yield* fs.writeFileString(path.join(images, "rootfs.ext4"), "");
  yield* fs.writeFileString(path.join(images, "vmlinux"), "");
  yield* writeExecutable(path.join(images, "firecracker"));
  for (const tool of ["mkfs.ext4", "git", "mksquashfs"]) {
    yield* writeExecutable(path.join(bin, tool));
  }
  const probe = (
    kvmDevice = kvm,
    host: { platform: NodeJS.Platform; architecture: NodeJS.Architecture } = {
      platform: "linux",
      architecture: "x64",
    },
    missingGuestAgent?: { readonly detail?: string },
    buildsMissingImage = false,
    isolated = false,
  ) =>
    probeHost({
      imageDirectory: images,
      kvmDevice,
      searchPath: bin,
      missingGuestAgent: Effect.succeed(missingGuestAgent),
      buildsMissingImage,
      userManagerSocket: userManager,
      isolated,
    }).pipe(
      Effect.map((probe) => probe.availability),
      Effect.provideService(HostProcess.Platform, host.platform),
      Effect.provideService(HostProcess.Architecture, host.architecture),
    );
  return { fs, path, baseDir, images, bin, kvm, userManager, probe };
});

describe("VM availability", () => {
  it.effect("is available with KVM, the default images and the host tools", () =>
    Effect.gen(function* () {
      const { probe } = yield* setup;
      assert.deepEqual(yield* probe(), { available: true });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("names the first thing missing", () =>
    Effect.gen(function* () {
      const { fs, path, baseDir, images, bin, kvm, userManager, probe } = yield* setup;
      const linux = { platform: "linux", architecture: "x64" } as const;
      assert.deepEqual(yield* probe(path.join(baseDir, "no-kvm"), linux, {}), {
        available: false,
        reason: "guest-agent-missing",
      });
      assert.deepEqual(yield* probe(kvm, linux, { detail: "/checkout/t3-vm-agent" }), {
        available: false,
        reason: "guest-agent-missing",
        detail: "/checkout/t3-vm-agent",
      });
      assert.deepEqual(yield* probe(path.join(baseDir, "no-kvm")), {
        available: false,
        reason: "kvm-unavailable",
        detail: path.join(baseDir, "no-kvm"),
      });
      // A headless server's user manager is gone once its user logs out, unless they linger.
      yield* fs.remove(userManager);
      assert.deepEqual(yield* probe(), {
        available: false,
        reason: "systemd-user-manager-missing",
        detail: userManager,
      });
      yield* fs.writeFileString(userManager, "");
      yield* fs.rename(path.join(images, "rootfs.ext4"), path.join(baseDir, "rootfs.ext4"));
      assert.deepEqual(yield* probe(), {
        available: false,
        reason: "rootfs-missing",
        detail: path.join(images, "rootfs.ext4"),
      });
      // A server that builds the image starts without one.
      assert.deepEqual(yield* probe(kvm, linux, undefined, true), { available: true });
      yield* fs.rename(path.join(baseDir, "rootfs.ext4"), path.join(images, "rootfs.ext4"));
      yield* fs.remove(path.join(images, "vmlinux"));
      assert.deepEqual(yield* probe(), {
        available: false,
        reason: "kernel-missing",
        detail: path.join(images, "vmlinux"),
      });
      yield* fs.writeFileString(path.join(images, "vmlinux"), "");
      yield* fs.chmod(path.join(images, "firecracker"), 0o644);
      assert.deepEqual(yield* probe(), {
        available: false,
        reason: "firecracker-missing",
        detail: path.join(images, "firecracker"),
      });
      yield* fs.chmod(path.join(images, "firecracker"), 0o755);
      // Only isolated VMs get ACLs.
      assert.deepEqual(yield* probe(kvm, linux, undefined, false, true), {
        available: false,
        reason: "host-tool-missing",
        detail: "setfacl",
      });
      yield* fs.writeFileString(path.join(bin, "setfacl"), "#!/bin/sh\n");
      yield* fs.chmod(path.join(bin, "setfacl"), 0o755);
      assert.deepEqual(yield* probe(kvm, linux, undefined, false, true), { available: true });
      yield* fs.remove(path.join(bin, "mksquashfs"));
      assert.deepEqual(yield* probe(), {
        available: false,
        reason: "host-tool-missing",
        detail: "mksquashfs",
      });
      yield* fs.remove(path.join(bin, "git"));
      assert.deepEqual(yield* probe(), {
        available: false,
        reason: "host-tool-missing",
        detail: "git",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { platform: "darwin", architecture: "arm64" },
    { platform: "win32", architecture: "x64" },
    { platform: "linux", architecture: "arm64" },
  ] as const)("is unsupported on $platform $architecture", ({ platform, architecture }) =>
    Effect.gen(function* () {
      const { probe, kvm } = yield* setup;
      const availability = yield* probe(kvm, { platform, architecture });
      assert.deepEqual(availability, { available: false, reason: "unsupported-platform" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
