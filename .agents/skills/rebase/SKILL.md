---
name: rebase
description: Back up the fork's main branch to a dated fork branch, rebase it onto upstream's latest release, bump the fork's own pins (Firecracker, kernel, base images, CI tools), then re-prove VM isolation (independent subagent review plus vm:prove) before force-pushing.
disable-model-invocation: true
---

# Rebase the fork

The fork's `main` branch adds VM-isolated threads to upstream T3 Code; `docs/internals/18_vm-threads.md` is its maintainer summary. Below, `main` is always the fork's branch (local `main`, tracking `<fork remote>/main`); upstream's is `<upstream>/main`. A **hole** is any way a VM thread's agent can reach the host, the user's credentials, other threads or projects, or the network beyond the routes the server builds for it.

Upstream **drift** is the main risk. Upstream doesn't know VM threads exist, so every new feature that reads a thread's folder, starts a process, or adds an MCP tool is a hole until the branch closes it, and a clean merge says nothing about that. The rebase is done when the branch sits on upstream's latest release, checks are green, an independent reviewer finds no hole, and `vm:prove` passes.

## 1. Back up, then pin the refs

Fetch `<upstream>/main` with `--tags` (`<upstream>` is the remote pointing at `pingdotgg/t3code`) and `<fork remote>/main` (`<fork remote>` is the remote local `main` tracks).

The target is upstream's latest release, not `<upstream>/main`'s tip: a release is a tag on `<upstream>/main` named `vX.Y.Z` with no suffix (`-nightly`, `-preview` and `-alpha` tags are not releases).

```sh
release=$(git tag --list 'v[0-9]*' --sort=-v:refname | grep -Exm1 'v[0-9]+(\.[0-9]+)*')
```

If `git merge-base --is-ancestor "$release" main` succeeds, the branch already contains that release: stop and tell the user there is nothing to rebase onto yet.

Then back up the local `main` tip to a fork branch named for today's date and the upstream version the branch sits on:

```sh
version=$(git describe --tags --abbrev=0 --match 'v[0-9]*' "$(git merge-base main <upstream>/main)")
backup="backup/$(date +%F)-$version"
git branch "$backup" main
git push <fork remote> "$backup"
```

Push it plainly, without force. If the name already holds a different commit, locally or on the fork, add `-2` and retry.

Then local `main` must equal the fork's copy; if they differ, stop and ask the user. Record:

- `OLD_BASE`: `git merge-base main <upstream>/main`
- `NEW_BASE`: `$release`, by name and by commit (`git rev-parse "$release^{commit}"`)
- `FORK_TIP`: the fork's `main` commit, for the push lease
- `BACKUP`: the backup branch, the rollback

Done when `git ls-remote <fork remote> "refs/heads/$backup"` shows the `main` tip, all four are recorded, and you know how far upstream moved (`git log --oneline OLD_BASE..NEW_BASE | wc -l`).

## 2. Rebase in a worktree

Create `git worktree add ../t3code-vm-rebase -b main-rebase main` next to the user's checkout, so their checkout and anything running from it keep the old branch. Run `vp i` there.

Register the translation catalog merge driver. It merges catalogs by key, so they stop the rebase only when both sides changed one key differently. Copy it out of the tree, because the branch's early commits predate it:

```sh
common=$(git rev-parse --path-format=absolute --git-common-dir)
cp .agents/skills/rebase/merge-catalog.mjs "$common/vm-merge-catalog.mjs"
git config merge.vm-catalog.driver "node $common/vm-merge-catalog.mjs %O %A %B %P"
mkdir -p "$common/info"
grep -qxF 'apps/*/src/i18n/translations/*.json merge=vm-catalog' "$common/info/attributes" 2>/dev/null ||
  echo 'apps/*/src/i18n/translations/*.json merge=vm-catalog' >> "$common/info/attributes"
```

Fold the branch into one commit per area with `bash .agents/skills/rebase/reshape.sh OLD_BASE`. It keeps the tree and lists each folded commit's subject in its area's message, so the rebase stops at most once per area for an upstream hunk, however many commits since the last rebase touched it. It refuses a changed path that no area claims; add that path to an area in the script. Record `RESHAPED` (the new `HEAD`), then run `git -c rerere.enabled=true rebase NEW_BASE`.

Resolve each conflict by keeping upstream's change and re-applying the VM behaviour on top of it. VM checks, `isolation` fields, fail-closed branches and their tests always survive the resolution. When upstream restructured the code, re-implement the VM change on the new structure (read the original commit with `git show`) instead of forcing the old text in. When the commit only wrapped or re-indented upstream code, `git diff -w <commit>~ <commit>` shows its real change: take upstream's side (`git show :2:<path>`) and re-apply that. Prefer re-applying beside upstream's lines (an early return, a separate case, a new file) over editing inside them, so the next rebase conflicts less.

VM tests live in fork-owned files beside the upstream test file, so a resolution cannot drop them. A new VM test goes there too:

- `Foo.vm.test.ts` when the tests need only small helpers; copy those in.
- `Foo.vm.testkit.ts` when they need `Foo.test.ts`'s harness. `Foo.test.ts` exports those helpers and imports the testkit in one line, so the tests run through that import. Keep that line and the exports when resolving `Foo.test.ts`; knip flags a testkit whose import went missing. The testkit loads before `Foo.test.ts` defines its constants, so read one at the testkit's top level lazily (`Layer.suspend(() => layerTest)`).
- `Foo.vm.browser.testkit.tsx` for a browser test: it exports a function that registers the tests, and `Foo.browser.test.tsx` calls it last. The import-line form hangs the browser runner under `vi.mock`.

Take helpers from a testkit or a non-test module only: importing a `.test.ts` file registers all its tests a second time.

Some files have their own resolution:

- `pnpm-lock.yaml`: take upstream's, then `vp i`.
- `apps/server/src/provider/agentContextBudget.json`: set it to the values its test reports as measured.
- Translation catalogs (`apps/*/src/i18n/translations/*.json`) the driver left conflicted: keys are hashes of the English text and the translations are hand-written, so keep both sides' entries.

After the rebase, run `vp run i18n:generate` in `apps/web` and `apps/mobile`, then `vp run i18n:check`, and re-translate any VM string that fell back to English. Then `vp fmt apps/*/src/i18n/translations` and fold any change into the i18n commit, since regenerated or driver-merged catalogs can fail the format check.

Then list what the resolutions lost: `node .agents/skills/rebase/missing-lines.mjs OLD_BASE RESHAPED`. It prints each line the branch added that no longer appears in its file at `HEAD`. Most hits are lines you deliberately re-implemented on upstream's new structure. The rest are losses, typically a VM case that lived inside an upstream test upstream deleted or rewrote; restore those, beside upstream's code rather than inside it.

Done when the rebase has finished, `git range-diff --creation-factor=100 OLD_BASE..RESHAPED NEW_BASE..HEAD` pairs every area commit, none dropped or emptied without a reason you can state, and you can state a reason for every line `missing-lines.mjs` still prints.

## 3. Bump the fork's pins

The rebase brings upstream's dependency bumps. Nobody bumps the fork's own pins unless you do. Move each one to its newest stable release, one commit per pin (`chore(vm): Firecracker v1.19.0`), so a bump that breaks something can be dropped alone. Find the pins from the diff, not from memory: in `git diff NEW_BASE HEAD`, look for versions, `sha256`/`hash` values, `@sha256:` digests and action SHAs in lines the fork added. At the time of writing they are:

- **Firecracker**: `firecrackerVersion` and its source hash in `nix/flake.nix`. Then run `nix build ./nix#firecracker` and put its `sha256sum result` in `PINNED_FILES.firecracker`. `nix/firecracker/Cargo.lock` patches crates with RustSec advisories: if the new release's `Cargo.lock` has those versions or newer, delete it and its `postPatch`/`cargoDeps` in the flake; otherwise regenerate it from the release's lockfile with the same `cargo update -p <crate> --precise <version>`.
- **Guest kernel**: `kernelVersion` and its tarball hash in `nix/flake.nix`. Use the newest patch release of the same LTS line. Moving to a new line needs Firecracker's CI guest config for that line (`microvm-kernel-ci-x86_64-<line>.config`). Then run `nix build ./nix#vmlinux` and put `sha256sum result` in `PINNED_FILES.vmlinux`.
- **nixpkgs**: `nix flake update --flake ./nix`, or a newer `nixos-YY.MM` branch once one is released. This changes the kernel's bytes, so rebuild it and re-pin it.
- **Rootfs base image**: the `FROM` in `packages/vm-firecracker/image/Containerfile` follows `engines.node` in `package.json` (upstream's Node). Move to a newer Debian only on purpose. `repro-sources-list.sh` is vendored unchanged: take its newest tag and update the version in the comment.
- **CI's build container**: the `fedora:<N>@sha256:` in `f10-vm-rootfs.yml`, on the latest Fedora.
- **rclone**: the version and sha256 in each `f10-*.yml`. All copies use the same version.
- **Actions** in `f10-*.yml`: the commit SHA of the action's newest release tag, with that version in the comment. Upstream's workflows aren't the fork's to bump.
- **Fork-only packages**: `cargo update` in `native/vm-agent`, and the fork's own npm dependencies such as `@particle/dbus-next` in `packages/vm-firecracker`.

The fork doesn't own the cloudflared and audio.cpp pins: they follow upstream's versions, and the fork only mirrors them. The guest's Claude CLI follows the SDK version.

`node scripts/f10-mirror.ts --dry-run` checks every pin against upstream or its Nix build. A new pin's f10code.app URL returns 404 until the push to `main` mirrors it, so `vm:image` can't download it yet. Put the file yourself in a scratch home's image folder, `<dir>/vm/images/<hash>/<name>` (`vp run vm:image --base-dir <dir>` prints the folder before it downloads; a file whose sha256 matches the pin is accepted as-is), build with `vp run vm:image --base-dir <dir>`, and run `vm:prove` in step 6 with `--images <dir>/vm/images`. A Firecracker bump also re-pins `f10-vm-launch`, which is built with Firecracker's sha256.

Done when each pin is on its newest release or has a stated reason to stay, and the dry run passes.

## 4. Checks

Run `vp i`, then `vp run check:changed NEW_BASE` (it covers the whole branch), then `vp run vm:image` and `vp test run packages/vm-firecracker` on this KVM host so the VM-booting tests run too; they fail without the guest agent the image step builds.

A typecheck can fail in `check:changed` without its error standing out: it hides among about a thousand `TS377141` suggestions and reads `file(line,col): error`. `vp run --last-details` names the failing package; run `vp exec effect-tsgo tsrs --noEmit` there and grep for `): error`.

Web browser tests run from `apps/web` with `vp test run --project browser <file>`; without `--project` they hang. Ones that cannot launch a browser show up only as an unhandled error, not as failed tests. After an upstream Playwright bump, install its browser as CI does: `node apps/web/node_modules/playwright/cli.js install --only-shell chromium`.

Done when every test file in each total ran and passed, or each failure also fails on `NEW_BASE` alone (show it).

## 5. Isolation review

Start a fresh general-purpose subagent once steps 2 and 3 are done, alongside step 4, so its read isn't anchored on your conflict resolutions. Brief it with pointers only: read `.agents/skills/rebase/isolation-review.md`, then review the worktree with `OLD_BASE`, `NEW_BASE`, `RESHAPED` and `HEAD` filled in, writing its findings to a file outside the repo whose path you give it.

Fix every finding with a test that fails before the fix. A fix for VM behaviour a resolution lost belongs in that commit: `git commit --fixup=<commit>`, then `GIT_SEQUENCE_EDITOR=true git rebase -i --autosquash NEW_BASE`. A hole the branch already had gets a commit of its own. For a finding you judge false, or real but not a hole (nothing reaches the guest and the agent can't use it), write down why. Then send the same reviewer your fixes and reasons and have it recheck each finding.

Done when the reviewer agrees every finding is fixed, false, or not a hole.

## 6. Prove

Run `vp run vm:image` (it rebuilds only what changed, such as a new Claude CLI version from an SDK bump), then `vp run vm:prove --claude-instance <id>` with a signed-in Claude instance. Ask the user which instance if the default `claudeAgent` isn't signed in.

Done when `vm:prove` exits 0 on the tip you will push, after every fix.

## 7. Land

Show the user a summary: the release the branch now sits on, how far upstream moved, each conflict and how you resolved it, each pin bumped or held back, the review's findings and fixes, and the `vm:prove` result. Rewriting the fork needs the user's yes. Then:

1. Move `main` to the rebased tip. If a checkout has `main` checked out, confirm it is clean and run `git reset --keep main-rebase` there; otherwise `git branch -f main main-rebase`. Tell the user to restart anything running from that checkout.
2. `git push --force-with-lease=main:FORK_TIP <fork remote> main`.
3. Remove the worktree and the `main-rebase` branch. Keep `BACKUP`, locally and on the fork, until the user drops it.
