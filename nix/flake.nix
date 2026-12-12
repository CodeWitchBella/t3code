{
  # Third-party binaries F10 Code ships, rebuilt from source so anyone can check them bit for bit.
  # Pins with `nix` in packages/vm-firecracker/src/guestImage.ts name these outputs; each is a
  # single file, the one scripts/f10-mirror.ts uploads. Runbook: docs/operations/06_f10-release.md.
  description = "F10 Code's reproducible third-party binaries";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";

  outputs =
    { nixpkgs, ... }:
    let
      pkgs = nixpkgs.legacyPackages.x86_64-linux;
      inherit (pkgs) lib;

      firecrackerVersion = "1.18.0";
      firecrackerSource = pkgs.fetchFromGitHub {
        owner = "firecracker-microvm";
        repo = "firecracker";
        tag = "v${firecrackerVersion}";
        hash = "sha256-JA9NjEYOVegrRJqOtyMqB/hrkhRggg3CpcDyXLYlfq0=";
      };

      # Static musl, as upstream's release binaries are; the musl target picks Firecracker's seccomp
      # filters for musl. Built like upstream's tools/release.sh:
      # - nixpkgs' target rustflags replace the repository's [build] rustflags, so these restore
      #   its -Ccodegen-units=1 (without nixpkgs' forced frame pointers) and add a build ID;
      # - aws-lc-sys builds its bundled aws-lc with the repository's [env] (no jitter entropy, no
      #   AVX-512), not nixpkgs' system aws-lc, which upstream never tested.
      # Never give the release profile debug info: build.rs then embeds an allow-all filter.
      # firecracker/Cargo.lock is v1.18.0's with serde_json 1.0.157 (RUSTSEC-2026-0649, -0650,
      # -0659) and serde 1.0.230 (1.0.229 is yanked), as upstream's main has them. Drop it once a
      # Firecracker release has these versions.
      firecrackerBuild = pkgs.pkgsStatic.firecracker.overrideAttrs (old: {
        version = firecrackerVersion;
        src = firecrackerSource;
        postPatch = (old.postPatch or "") + ''
          cp ${./firecracker/Cargo.lock} Cargo.lock
        '';
        cargoDeps = pkgs.pkgsStatic.rustPlatform.importCargoLock {
          lockFile = ./firecracker/Cargo.lock;
          outputHashes."micro_http-0.1.0" = "sha256-UTj6L1WjgWgopiAic/30KfTS/U84tuXZpJjiChCR+/k=";
        };
        doCheck = false;
        dontCargoUseSystemLibs = true;
        # pkgsStatic propagates buildInputs, and aws-lc-sys links a system aws-lc it can find.
        buildInputs = [ ];
        propagatedBuildInputs = [ ];
        env = (old.env or { }) // {
          AWS_LC_SYS_USE_SYSTEM = "0";
          CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_RUSTFLAGS = lib.concatStringsSep " " [
            "-Ctarget-feature=+crt-static"
            "-Ccodegen-units=1"
            "-Clink-arg=-Wl,--build-id=sha1"
          ];
        };
      });

      # The guest kernel: kernel.org's source with the config Firecracker's CI builds its 6.18
      # guest kernel from (resources/rebuild.sh), which has virtio-vsock, ext4, devtmpfs and the
      # KVM PTP clock built in.
      kernelVersion = "6.18.62";
      guestConfigs = "${firecrackerSource}/resources/guest_configs";
      vmlinux = pkgs.stdenv.mkDerivation {
        pname = "vmlinux";
        version = kernelVersion;
        src = pkgs.fetchurl {
          url = "mirror://kernel/linux/kernel/v6.x/linux-${kernelVersion}.tar.xz";
          hash = "sha256-SQp67fGzVcVl06bAUzPMzLXaggZOyka1kESKcJnX1lE=";
        };
        nativeBuildInputs = with pkgs; [
          bc
          bison
          flex
          perl
          python3
        ];
        buildInputs = with pkgs; [
          elfutils
          openssl
        ];
        enableParallelBuilding = true;
        # The compiler wrapper's hardening flags are not the kernel's to take.
        hardeningDisable = [ "all" ];
        makeFlags = [
          "KBUILD_BUILD_USER=f10code"
          "KBUILD_BUILD_HOST=nix"
          "KBUILD_BUILD_VERSION=1"
        ];
        postPatch = "patchShebangs scripts tools";
        configurePhase = ''
          runHook preConfigure
          export KBUILD_BUILD_TIMESTAMP="$(date -u -d @$SOURCE_DATE_EPOCH)"
          # Later files override earlier ones, as in Firecracker's CI.
          awk 1 ${guestConfigs}/microvm-kernel-ci-x86_64-6.18.config \
            ${guestConfigs}/ci.config ${guestConfigs}/nvme.config ${guestConfigs}/efi.config >.config
          make $makeFlags olddefconfig
          runHook postConfigure
        '';
        buildFlags = [ "vmlinux" ];
        installPhase = ''
          install -m 0644 vmlinux $out
        '';
        dontFixup = true;
      };

      # Fails unless Firecracker embeds the seccomp filters compiled from the musl target's JSON,
      # so a build that fell back to resources/seccomp/unimplemented.json (allow-all) never ships.
      firecracker =
        pkgs.runCommand "firecracker" { nativeBuildInputs = [ pkgs.python3 ]; } ''
          ${firecrackerBuild}/bin/seccompiler-bin --target-arch x86_64 \
            --input-file ${firecrackerSource}/resources/seccomp/x86_64-unknown-linux-musl.json \
            --output-file filters.bpf
          python3 -c 'import sys; f = open(sys.argv[1], "rb").read(); b = open(sys.argv[2], "rb").read(); sys.exit(0 if len(f) > 1000 and f in b else "Firecracker does not embed its musl seccomp filters")' \
            filters.bpf ${firecrackerBuild}/bin/firecracker
          install -m 0755 ${firecrackerBuild}/bin/firecracker $out
        '';

      # Static, so a host without bubblewrap (Fedora Server has no Flatpak) can still run it.
      bwrap = pkgs.runCommand "bwrap" { } ''
        install -m 0755 ${pkgs.pkgsStatic.bubblewrap}/bin/bwrap $out
      '';

      # Starts a VM rootless (see the header of f10-vm-launch/src/main.rs). Built like Firecracker,
      # static musl with one codegen unit and a build ID; it execs only the bwrap and Firecracker
      # above, whose sha256s it takes from those outputs as it builds.
      f10-vm-launch-build = pkgs.pkgsStatic.rustPlatform.buildRustPackage {
        pname = "f10-vm-launch";
        version = (lib.importTOML ./f10-vm-launch/Cargo.toml).package.version;
        src = lib.fileset.toSource {
          root = ./f10-vm-launch;
          fileset = lib.fileset.unions [
            ./f10-vm-launch/Cargo.toml
            ./f10-vm-launch/Cargo.lock
            ./f10-vm-launch/src
          ];
        };
        cargoLock.lockFile = ./f10-vm-launch/Cargo.lock;
        env.CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_RUSTFLAGS = lib.concatStringsSep " " [
          "-Ctarget-feature=+crt-static"
          "-Ccodegen-units=1"
          "-Clink-arg=-Wl,--build-id=sha1"
        ];
        # Exported in the shell every phase runs in, so the tests see them too.
        preBuild = ''
          export F10_FIRECRACKER_SHA256=$(sha256sum ${firecracker} | cut -d' ' -f1)
          export F10_BWRAP_SHA256=$(sha256sum ${bwrap} | cut -d' ' -f1)
        '';
      };
      f10-vm-launch = pkgs.runCommand "f10-vm-launch" { } ''
        install -m 0755 ${f10-vm-launch-build}/bin/f10-vm-launch $out
      '';

      # RustSec advisories that don't apply to the binaries, each with the reason.
      auditIgnores = { };

      # Checks the Rust binaries given against the RustSec advisory DB, from the dependency list
      # cargo-auditable embeds. A sandboxed check could not fetch the DB, so this is an app.
      audit = pkgs.writeShellApplication {
        name = "audit";
        runtimeInputs = [
          pkgs.cargo-audit
          pkgs.binutils-unwrapped
        ];
        text = ''
          for file in "$@"; do
            # Not grep -q: quitting early kills readelf with SIGPIPE, which pipefail reports.
            readelf -S "$file" | grep '\.dep-v0' >/dev/null || {
              echo "$file has no cargo-auditable dependency list" >&2
              exit 1
            }
          done
          cargo-audit audit ${
            lib.concatMapStringsSep " " (id: "--ignore ${id}") (lib.attrNames auditIgnores)
          } bin "$@"
        '';
      };
    in
    {
      packages.x86_64-linux = {
        inherit vmlinux;
        inherit firecracker;
        inherit f10-vm-launch;
        inherit bwrap;
      };

      apps.x86_64-linux.audit = {
        type = "app";
        program = lib.getExe audit;
      };
    };
}
