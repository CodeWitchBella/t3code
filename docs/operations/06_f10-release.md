# F10 Code release runbook

F10 Code (this fork) ships Linux x64 and arm64 builds (AppImage, .deb, the headless server archive, and a [Flatpak](#flatpak)) from GitHub Actions to `https://f10code.app/releases`, on two tracks: Nightly and Stable. Upstream's CI flow is in [03_release.md](./03_release.md); of it, F10 reuses only the per-platform [`release-desktop.yml`](../../.github/workflows/release-desktop.yml).

## How a release moves

1. [`f10-release.yml`](../../.github/workflows/f10-release.yml) runs every night at 03:00 UTC (04:00 CET). If the branch head already carries a nightly tag, nothing changed and it stops. Otherwise it builds the JS bundle once, packages it on `ubuntu-24.04` and `ubuntu-24.04-arm` (each job smoke-tests its server archive), and publishes the nightly.
2. The nightly run then starts a stable run of the same commit, which builds again with the stable version and parks the result in the bucket's `staging/v<version>/`, where no feed points.
3. [`f10-promote.yml`](../../.github/workflows/f10-promote.yml) runs every night at 01:13 UTC. It promotes the newest staged build that was staged at least 7 days ago, is not held, and whose nightly was published, then deletes it and every older staged build.

So Stable follows Nightly a week behind, one day at a time. Each nightly tags its commit `f10/v<version>`, which is how the next night knows nothing changed and how the stable run finds its nightly. Stable is not tagged: the staged build records its commit, and tagging an older commit is refused once `main` has changed a workflow file.

Stable is a second build rather than the nightly's own files because the version decides the track, product name, icons and AppImage name, and both the desktop app and servers ignore updates of the other track. Building both on the same night, instead of rebuilding a week later, keeps the stable build's dependencies the ones the nightly shipped: the server archive and the packaged app install without the lockfile.

## Versions

Both tracks count `N`, the commits since the nearest stable upstream tag (`vX.Y.Z`): Stable is `<upstream>-f10.N` and Nightly is `<upstream>-nightly.YYYYMMDD.N`. The nightly form is what the app reads as the Nightly track ([`cliReleaseChannelOf`](../../packages/shared/src/cliRelease.ts)). electron-updater never downgrades, so each release must be higher than its track's published one; the script refuses anything else. N grows with every fork commit and every upstream commit a rebase brings in, and restarts when a rebase reaches a newer stable tag, which raises the base version. Nightly tags would not work as the base: several share one base version, so a rebase onto a newer nightly would lower N.

The version is written into the package manifests only inside CI, so release commits never conflict with upstream. Tags are not `v*` because that pattern starts upstream's `release.yml` on the fork.

## Feed layout

Builds bake `https://f10code.app/releases` into the app ([`build-desktop-artifact.ts`](../../scripts/build-desktop-artifact.ts)) and the server (`RELEASE_FEED_URL` in [`distribution.ts`](../../packages/shared/src/distribution.ts)), so this layout can never move for installed copies. The R2 bucket serves it from `releases/`:

- `latest-linux.yml`, `latest-linux-arm64.yml`, `nightly-linux.yml`, `nightly-linux-arm64.yml`: one feed per track and architecture, uploaded with `Cache-Control: no-cache` after every file they name. Desktop apps and servers alike read their own. Publish and stage add `databaseMigration`, the build's highest server migration, which stands in for upstream's npm `t3code.databaseMigration`: without it, switching tracks is refused as "predates database checks".
- `v<version>/`: each release's AppImages, .debs, blockmaps, server archives `t3-<version>-linux-<x64|arm64>.tar.gz` and their `SHA256SUMS`, immutable once uploaded. This is upstream's release-download layout, so the server's download, checksum and update-mirror code works unchanged. `0.1.14-f10.336`, the first release, predates the server and sits in `0.1.14-f10.336/`.
- `F10-Code-x86_64.AppImage`, `F10-Code-arm64.AppImage`, and the `F10-Code-Nightly-*` pair: the newest AppImages, the download links for new installs. They have no version in the name, so an update replaces the file in place.

The bucket root serves the landing page and [`install.sh`](../../scripts/f10-install.sh), which each promotion uploads from the promoted commit. `staging/` holds builds waiting for promotion.

## Flatpak

The Flatpak (`app.f10code.F10Code`, [`packaging/flatpak`](../../packaging/flatpak)) is self-hosted: a GPG-signed OSTree repository at `https://f10code.app/flatpak/repo/`, described by `flatpak/f10code.flatpakrepo`, plus a single-file bundle per release. It is not on Flathub; its runtime (`org.freedesktop.Platform` with `org.electronjs.Electron2.BaseApp`) is, and the `.flatpakrepo` and bundles point there for it. Users install it as [docs/user/flatpak.md](../user/flatpak.md) says.

### What runs where

The manifest repacks a release's `.deb` (the Electron app) and its server archive (`t3-<version>-linux-<arch>.tar.gz`, unpacked at `/app/server`). The window runs in the sandbox under zypak. The server does not: [`DesktopFlatpak`](../../apps/desktop/src/app/DesktopFlatpak.ts) starts `/app/server/t3` on the host with `flatpak-spawn --host --watch-bus`, by its host path (`app-path` in `/.flatpak-info`), forwarding the bootstrap and telemetry descriptors. Only that command line uses the host path: a system installation's lives under `/var/lib/flatpak`, which the sandbox can't see even with `--filesystem=host`, so everything checked from the sandbox uses `/app`. Nothing secret goes on the command line, which any local user can read in `/proc`; the host server reads the session's environment and the login shell's instead. So git, provider CLIs, terminals and VMs see the host exactly as an AppImage's server does, and every path the server hands a systemd unit (`~/.f10`, the VM images, Firecracker) is a host path; nothing under `/app` or the sandbox's `/run` ever reaches one. The host server is the server archive, not Electron as Node, because Electron needs the runtime's GTK and NSS, which a host need not have; the archive needs only glibc, as `install.sh` installs do. The `f10` command points at the installation's `active/files`, which survives updates. The running server doesn't: an update moves the running commit's folder to the installation's `.removed/` (`flatpak_dir_undeploy`), which Flatpak deletes after the app exits. The server already running keeps working, but anything that starts its executable again by path fails, and the desktop can't start the server again: it sees the host path gone and asks for a restart of the app instead of retrying.

Permissions: `--talk-name=org.freedesktop.Flatpak` is the host access, and with it the sandbox is no security boundary at all; `--filesystem=host` lets the window open any project and keeps the paths it shows the server's; the rest are the window's display, sound, notifications, tray and secret service. No `--device=kvm` or system bus access: VMs start from the host server. Without `org.freedesktop.Flatpak` (a user override) the app starts its server inside the sandbox instead, and that server reports VM threads unavailable (`flatpak-sandbox`). Self-updates are off in the Flatpak; `flatpak update` updates it.

### Pipeline

- `f10-release.yml`'s `flatpak` job builds each architecture on its own runner from that run's `.deb` and server archive (`scripts/f10-flatpak.sh build`), with flatpak-builder from Ubuntu, into an unsigned bundle of branch `nightly` or `stable`. Nothing else waits for it, so a broken Flatpak never holds back a release.
- After a nightly's publish, `flatpak_publish` runs `scripts/f10-flatpak.sh publish` for branch `nightly`. A stable run's `flatpak_publish` instead puts the unsigned bundles in `staging/v<version>/flatpak/`. `f10-release.sh promote` copies the promoted build's to `flatpak/pending/v<version>/`, out of the staging it purges, and `f10-promote.yml`'s last step (`scripts/f10-flatpak.sh publish-pending`) publishes the newest waiting build to branch `stable` and deletes the waiting folders only then. Both run in the `f10-feed` concurrency group, so only one writes the repository at a time.
- `publish` needs no repository state in CI: it pulls the newest commit of every `app/` ref from f10code.app into a fresh local repository (verifying the summary and commits against the signing key), adds each bundle's commit to its branch with `build-commit-from` (so the branch's history continues), signs, and regenerates the summary, summary index and appstream branches with `build-update-repo`. It uploads objects the bucket lacks (`--ignore-existing`; they are content-addressed, so never replaced), then `refs/heads`, `config` and the summary files with `Cache-Control: no-cache`, and checks f10code.app serves the new summary. Then come the signed bundles, `releases/v<version>/F10-Code-<version>-<x86_64|aarch64>.flatpak`, which carry the repository URL and key so a bundle install updates from it, the unversioned `releases/F10-Code[-Nightly]-<arch>.flatpak`, and `flatpak/f10code.flatpakrepo`, written from the key each time.
- No static deltas: clients fetch the changed objects. Nothing deletes old commits' objects, so `flatpak update --commit=` can go back; a retention cleanup must keep every object reachable from the refs, and a later prune must not race a publish.

A failed publish can run again: it starts from the summary f10code.app serves, and clients read only that summary, so a publish that failed before the summary went up left nothing they see. A summary that doesn't answer 200 or 404 fails the publish rather than starting a repository without the other branch. A failed stable publish leaves its bundles in `flatpak/pending/`, so the next `promote` run of `f10-promote.yml` (daily, or by hand) tries again and fails red until it succeeds; a nightly's is published by the next nightly, or by re-running its `flatpak_publish` job.

### Flatpak signing key

Flatpak remotes verify GPG signatures, so `publish` refuses to run without `F10_FLATPAK_GPG_PRIVATE_KEY`, failing only its own step. To create the key, once, on a trusted machine, in a checkout whose `gh` default repository is the fork:

```sh
export GNUPGHOME="$(mktemp -d)"
gpg --batch --passphrase '' --quick-gen-key 'F10 Code Flatpak <flatpak@f10code.app>' rsa4096 sign never
gpg --armor --export-secret-keys > f10code-flatpak.private.asc
gpg --armor --export > f10code-flatpak.public.asc
gh secret set F10_FLATPAK_GPG_PRIVATE_KEY --env f10-release < f10code-flatpak.private.asc
```

Keep `f10code-flatpak.private.asc` offline as the backup and delete the temporary `GNUPGHOME`. CI needs it without a passphrase. The public key needs no setup: `publish` exports it into the `.flatpakrepo` (`GPGKey=`, base64 of the binary key) and the bundles. Every installed copy trusts that key, so replacing it means users re-adding the remote; publishing with a new key also fails its own check against the commits the old one signed, until the repository is started afresh.

## Third-party files

The third-party binaries F10 Code downloads at runtime (Firecracker, the guest kernel, cloudflared, audio.cpp's libraries and data) come from the bucket's `deps/<sha256>/<file name>`: upstream's bytes unchanged, or the fork's own reproducible build (see below), so f10code.app is the only host the fork depends on. Claude stays on Anthropic's downloads.claude.ai. Each pin is an `upstream` URL or a flake output, and the sha256 of the bytes it serves, kept beside the code that downloads it (`PINNED_FILES` in [`guestImage.ts`](../../packages/vm-firecracker/src/guestImage.ts), `CLOUDFLARED_RELEASE_ASSETS` in [`relayClient.ts`](../../packages/shared/src/relayClient.ts), [`audio-cpp/src/runtime.ts`](../../packages/audio-cpp/src/runtime.ts)); [`mirroredUrl`](../../packages/shared/src/distribution.ts) derives the download URL from it.

[`f10-mirror.yml`](../../.github/workflows/f10-mirror.yml) runs [`scripts/f10-mirror.ts`](../../scripts/f10-mirror.ts) on every push to `main` that touches those files, every Monday, and before every release from `f10-release.yml`. It uploads each pinned file the bucket lacks after checking upstream's bytes or the build against the pin, and never replaces an object: the key names its content.

To add or bump an upstream pin, change its `upstream` and `sha256` (from upstream's published checksums where there are any), and list a new pin source in the script and in the workflow's `paths`. `node scripts/f10-mirror.ts --dry-run` downloads or builds every pin and checks it without uploading. Until the push to `main` has mirrored it, the new URL answers 404.

### Built with Nix

The guest kernel, Firecracker, bwrap and the rootless VM launcher `f10-vm-launch` are not upstream's bytes: their pins name an output of [`nix/flake.nix`](../../nix/flake.nix) instead of an `upstream` URL (`{ nix: "vmlinux", sha256 }`), served at `deps/<sha256>/<output>`. The flake builds them bit for bit from source, with nixpkgs pinned by `nix/flake.lock`: the kernel from kernel.org's with the guest config Firecracker's CI uses for that kernel line, Firecracker as a static musl binary like upstream's release, and `f10-vm-launch` (from [`nix/f10-vm-launch`](../../nix/f10-vm-launch)) the same way. The launcher runs only the bwrap and Firecracker whose sha256s it was built with, taken from the flake's own outputs, so re-pinning either re-pins it too. The mirror script runs `nix build` for such a pin the bucket lacks, checks the result against the pin and uploads it; the workflow installs Nix for it.

Before uploading anything, the script audits Firecracker and `f10-vm-launch`, built or as the bucket serves them: the flake's `audit` app runs nixpkgs' `cargo audit bin`, which reads the dependency list cargo-auditable embeds in each binary and checks it against the RustSec advisory DB. A vulnerability fails the mirror, and so the release; unsound and yanked crates only warn. The Monday run fails when an advisory appears for binaries already shipped. Fix it with a Firecracker release whose `Cargo.lock` has the fixed crate, or meanwhile with `cargo update -p <crate> --precise <version>` in the flake's patched lockfile, `nix/firecracker/Cargo.lock` (the launcher's is `nix/f10-vm-launch/Cargo.lock`); an advisory that doesn't apply goes in `auditIgnores` in the flake, with the reason. To audit a build by hand: `nix run ./nix#audit -- $(nix build ./nix#firecracker ./nix#f10-vm-launch --no-link --print-out-paths)`.

Anyone can check a pinned file: `nix build ./nix#vmlinux` and compare `sha256sum result` with the pin, or with the file f10code.app serves; `nix build ./nix#vmlinux --rebuild` builds it again and fails if the bytes differ. To bump one, change the version and source hash in the flake (or `nix flake update` for nixpkgs), build it, and put the new sha256 in the pin. A new pin changes the file's inputs, so every server downloads it again.

## VM root filesystem

Packaged servers don't build the VM image's `rootfs.ext4`; they download the one CI built from their own guest files (`downloadRootfs` in [`guestImage.ts`](../../packages/vm-firecracker/src/guestImage.ts)), from the bucket's `vm/rootfs/<inputsHash>/`: `rootfs.ext4.zst` and `manifest.json`. `<inputsHash>` is the sha256 of the root filesystem's inputs (`rootfsInputsHash`), the hashes of the files in [`packages/vm-firecracker/image`](../../packages/vm-firecracker/image), so a folder is built once per change to that folder and is never replaced. Dev servers and `vp run vm:image` still build locally.

[`f10-vm-rootfs.yml`](../../.github/workflows/f10-vm-rootfs.yml) does it, run by `f10-release.yml` before publishing, so no release names a missing image. It skips the build when `manifest.json` already answers, and otherwise runs [`scripts/f10-vm-rootfs.ts`](../../scripts/f10-vm-rootfs.ts) `build`, which is `vp run vm:image`'s build with every timestamp clamped to `SOURCE_DATE_EPOCH`, the commit time of the last commit touching the image folder. With it set, apt installs from snapshot.debian.org as of that time ([`repro-sources-list.sh`](https://github.com/reproducible-containers/repro-sources-list.sh), vendored in the image folder), and the file system's UUID and hash seed come from the inputs hash. The job then builds the image a second time from the first one's manifest and fails unless the two `rootfs.ext4` files are identical. It uploads the manifest last: servers and the skip check both read it as "published". The builds run in a pinned Fedora container, because the runner's Podman and e2fsprogs are too old to clamp timestamps; Podman runs there as root, on vfs storage with chroot isolation.

`manifest.json` is the build's record, so nothing about it is pinned in Git: the `rootfs.ext4` and `.zst` sha256s and sizes, the inputs and their hash, `SOURCE_DATE_EPOCH` and the apt snapshot it chose, the base image reference and the digest it resolved to, every installed Debian package and version, the Podman and e2fsprogs versions, the commit, the run's URL, and `builtAt`, when the build ran. Servers check the image against its sha256.

To reproduce a published image, check out the manifest's `commit` and run `node scripts/f10-vm-rootfs.ts build --from-manifest https://f10code.app/vm/rootfs/<inputsHash>/manifest.json --out <dir>`. It builds from the manifest's base image digest and `SOURCE_DATE_EPOCH`, and fails unless `rootfs.ext4` comes out with the manifest's sha256. Other Podman or e2fsprogs versions than the manifest's may write a different file.

`node scripts/f10-vm-rootfs.ts hash` prints a checkout's folder name; `build --out <dir>` builds it locally with rootless Podman. To build a published image again, run the workflow by hand with a `ref`; it does nothing when that image is already there. A server that can't download its image shows the failure in VM availability, and its next VM start tries again.

## Retention data

Nothing deletes old releases, `deps/` files or root filesystems yet. So that a cleanup can, each release records what it references:

- `releases/v<version>/artifacts.json`, and `staging/v<version>/artifacts.json` while a stable build waits: `version`, `channel` (`nightly` or `stable`), `commit`, a stable build's `nightly`, `stagedAt` (stable only), `publishedAt` (when its feed first named it: a nightly's publish, a stable build's promotion), `deps` (every `deps/…` key the build downloads) and `vmRootfs` (its `vm/rootfs/<inputsHash>/` folder). Times are ISO 8601 UTC. `f10-release.yml`'s bundle job lists the references from the build's commit (`f10-mirror.ts --list` and `f10-vm-rootfs.ts hash`), and the publish job hands them to the script as the build's `references.txt`; publish and stage refuse a build without one. Promotion copies the staged record to `releases/` and adds `publishedAt`. `f10-release.sh status` shows the served releases' records.
- `deps/` and `vm/rootfs/` objects are written once and never replaced, so R2's LastModified is their upload time; they record nothing else.

A collector can keep the releases the four feeds name plus its rollback window (a release stops being served at the `publishedAt` of the next record of its channel, in version order), add every staged build, and treat the union of their `deps` and `vmRootfs` as in use. Anything else under `deps/` or `vm/rootfs/` whose LastModified, and any `releases/v*/` folder whose successor's `publishedAt`, is older than N days can go. Releases from before these records have no `artifacts.json`, so nothing they might use is known: until every kept release has one, a collector must not delete under `deps/` or `vm/rootfs/`. `releases/0.1.14-f10.336/` and the unversioned AppImages at the `releases/` root are outside this scheme.

## Servers

`curl -fsSL https://f10code.app/install.sh | sh` installs the newest Stable server into `~/.f10/runtime/versions/<version>` with an `f10` launcher in `~/.local/bin`; `T3CODE_VERSION=<version>` installs another, a nightly included. `f10 service install` runs it as the `f10code.service` systemd user unit. The command and unit are not upstream's `t3` and `t3code.service`, so both products fit on one machine. Inside each runtime the executable is still named `t3`.

Servers take every release from the feed: `f10 update` reads its track's feed, and a desktop app that updates a paired server sends it to its own version, which the server downloads from `v<version>/` and checks against `SHA256SUMS`. The server's release lookup (`server.getNpmRelease`, which upstream answers from npm's `t3`) reads the feeds too, so no server is ever sent to an upstream release. `T3CODE_RELEASE_BASE_URL` points a server and `install.sh` at another feed.

## Setup

- The bucket `f10code`, in the EU jurisdiction, with f10code.app attached as its custom domain.
- The GitHub environment `f10-release`, limited to the `main` branch, with the secrets `F10_R2_ENDPOINT` (the bucket's S3 API URL without the bucket, `https://<account>.eu.r2.cloudflarestorage.com`), `F10_R2_ACCESS_KEY_ID` and `F10_R2_SECRET_ACCESS_KEY` (an R2 token with Object Read & Write on the bucket), and `F10_FLATPAK_GPG_PRIVATE_KEY` ([Flatpak signing key](#flatpak-signing-key)). Scheduled runs only start from the default branch, which is `main`.

## Operating it

Both workflows can be run by hand from the Actions tab, or with `gh workflow run`:

- `f10-release.yml` with `channel: nightly` publishes a nightly now; `ref` builds another commit, and `publish: false` only builds, to try a change to the build. `channel: stable` stages the build of a commit whose nightly is published.
- `f10-promote.yml` with `action: status` lists the published versions and staged builds. `hold` keeps a staged build from being promoted, for a nightly found broken during its week; `unhold` releases it. `promote` with a `version` promotes that staged build at once, for a fix that cannot wait.

A failed publish can simply run again: a version folder is unreachable until a feed names it, so overwriting it is safe, and staging a version that is already staged does nothing.

To rehearse feed changes without R2, point the script at a local directory: `F10_FEED=$dir scripts/f10-release.sh publish <build-dir> <version> <sha>`, with build artifacts from `gh run download` and a `references.txt` written as the bundle job does. Serving `$dir` (for example `python3 -m http.server 48231`) and building with `T3CODE_DESKTOP_UPDATE_URL=http://127.0.0.1:48231/releases` rehearses an update; a test server takes the same feed through `T3CODE_RELEASE_BASE_URL`. Run test builds with a throwaway `HOME`; the app's data (`~/.f10`, `~/.config/f10code`) follows it.

## Pulling a bad release

Installed copies never downgrade. Hold the staged builds that carry the problem and fix forward with a higher version, or re-upload the previous release's feed files to stop copies that have not updated yet.

## Website

f10code.app's landing page is [`vm-fork/site/index.html`](../../vm-fork/site/index.html), one static file at the bucket root; R2 serves it for `/`. Staging copies it from the stable build's commit and promotion uploads it, so the page describes the Stable build it links to: a change goes live with the first promotion that contains it. To fix a mistake sooner, upload it by hand; the next promotion replaces it with that commit's copy:

```sh
export RCLONE_CONFIG_R2_TYPE=s3 RCLONE_CONFIG_R2_PROVIDER=Cloudflare RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true \
  RCLONE_CONFIG_R2_ENDPOINT="$F10_R2_ENDPOINT" \
  RCLONE_CONFIG_R2_ACCESS_KEY_ID="$F10_R2_ACCESS_KEY_ID" \
  RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$F10_R2_SECRET_ACCESS_KEY"
rclone copyto --ignore-times --header-upload "Cache-Control: public, max-age=300" \
  vm-fork/site/index.html r2:f10code/index.html
```
