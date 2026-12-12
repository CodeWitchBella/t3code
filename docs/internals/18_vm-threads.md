# VM threads

A VM thread runs its agent and terminals in a Firecracker microVM on the server's host
([user guide](../user/vm-threads.md)). Treat the guest as hostile. Everything it can reach on the
host is a route the server built for it, and each route decides from the thread, never from what
the guest sends. The runtime and proxy live in [`packages/vm-firecracker`](../../packages/vm-firecracker);
the server wires them in [`apps/server/src/vm`](../../apps/server/src/vm). Why the design rejected
other approaches, and the open work, are in [`vm-fork/`](../../vm-fork/README.md).

## The boundary

- **Three isolation levels, the strongest the host allows, picked per start.** **Jailed** while
  the per-user jailer setup works (`vm install-jailer`,
  [`jailerScript.ts`](../../packages/vm-firecracker/src/jailerScript.ts),
  [`jailer.ts`](../../packages/vm-firecracker/src/jailer.ts)): Firecracker runs as its slot's own
  uid ([below](#jailed-vms-own-uids)). **Isolated** where user namespaces work and the user has
  65,536 subordinate ids: Firecracker runs as a subordinate uid of its slot's, in a bubblewrap jail,
  under Landlock ([below](#isolated-vms)). **Contained** otherwise, only where systemd sandboxes a
  user unit: Firecracker runs as the server's OS user in that sandbox, under Landlock. With none
  possible a start refuses, naming the fix. `chooseIsolation` in
  [`launcher.ts`](../../packages/vm-firecracker/src/launcher.ts) decides from the jailer setup and
  the launcher's `probe`; `chooseHome` in
  [`FirecrackerVmRuntime.ts`](../../packages/vm-firecracker/src/FirecrackerVmRuntime.ts) applies it.
  Firecracker's seccomp filters apply at every level, and before them, while it builds or restores
  a VM, a `@system-service` allowlist: the jailed unit's `SystemCallFilter=`, or the launcher's
  ([`seccomp.rs`](../../nix/f10-vm-launch/src/seccomp.rs)). [SECURITY.md](../../SECURITY.md) records what
  each leaves in reach of an escape.
- **Rootless levels start through `f10-vm-launch`.** The launcher is pinned, fixed-purpose and
  never general: it runs only the pinned bwrap and Firecracker, checked against sha256s built into
  it, and builds their arguments itself (on Ubuntu its AppArmor profile grants it user namespaces,
  so a pass-through would be a bypass). The pin is no boundary against the caller, who can rewrite
  their own Firecracker between the check and the exec; it only keeps a root-installed launcher
  from running other programs under its profile beyond what ptrace of it allows anyway. It ships in each image folder beside the Firecracker and
  bwrap it pins. A root install (`vm install-launcher`, Ubuntu's AppArmor profile) at
  `/usr/libexec/f10-vm` wins, but only while it is root's and has the pinned sha256: an older
  install falls back to the image folder's copy, which the restricted host then refuses. Landlock is
  required: without it the launcher refuses, and so does the level choice. Its exit codes 64 to 72
  (`main.rs`) become boot errors that say which step failed.
- **Jailed: a system unit from a root-owned template.** `f10-vm-<uid>@<slot>.service` runs
  Firecracker's jailer as root (`ExecStart=!`) inside the unit's own mount namespace and an empty
  network namespace (`PrivateNetwork=`), and the jailer drops to the slot's uid. `!`, not `+`:
  `+` skips the unit's sandboxing (`VM_UNIT_SANDBOX` in `jailer.ts`, which the contained unit
  shares), and the jailer's root steps fit inside it.
- **Root never acts in a folder the user can write.** The jailer works by path as root
  (`pivot_root`, `mkdir`, `chown`, `mknod`) in its jail root, so the jail root is a root-owned
  folder on a tmpfs only the unit sees (`TemporaryFileSystem=`), and the thread directory is
  bound into it as `work`. The jail's `/dev` nodes and Firecracker's copy live and die with that
  tmpfs, out of the user's reach. The tmpfs is mounted `dev`, since systemd defaults it to `nodev`
  and Firecracker must open the jail's `/dev/kvm`. The unit also hides `/proc/misc`, so the
  jailer makes no `/dev/userfaultfd`, which Firecracker doesn't use.
- **The jailed unit trims what its root steps can do.** Its capability bounding set holds only what
  the jailer uses, its device policy lets it open only kvm and make only misc nodes, kvm and tun
  (tun by its class, `char-misc`: systemd drops a path entry whose node is missing, and the
  jailer's `mknod` then fails), and its system call filter covers
  Firecracker until Firecracker installs its own, after the VM is built: booting and restoring a
  snapshot (whose `vmstate` the VM's own uid can write) run under that filter alone. Rootless, the
  launcher installs the same allowlist, less the jailer's mount calls and `@keyring` (contained,
  Firecracker runs as the user, whose keyrings it would reach), just before it execs Firecracker.
  The bounding set and device policy live in the jailed unit only, since a user unit can't open
  `/dev/kvm` under a device policy. Never add `PrivateDevices=`, which hides
  `/dev/kvm` from the jailer.
- **The polkit rule is narrow and fails closed.** The user starts, stops and cleans exactly their
  own `f10-vm-<uid>@<5 digits>` units, and a bus-policy drop-in lets `CleanUnit` reach polkit at all.
  systemd asks polkit the same question for `StartTransientUnit`, and refuses a transient unit of
  that name only while the template exists, so the rule answers only after checking the template
  is there, and uninstalling removes the rule first, then stops any VM started since its check of
  running ones, which the server could no longer stop. Fedora's SELinux policy lets polkitd search
  `/etc/systemd/system` but not stat the files in it, which would fail that check closed; under
  SELinux the installer loads a module (`f10-vm.cil`) allowing exactly that. Fedora's policy also lets
  systemd (`init_t`) empty a `var_lib_t` folder but not `rmdir` it, so the same module gives
  `/var/lib/f10-vm` its own ordinary file type, `f10_vm_var_lib_t`, and lets systemd remove only
  folders of that type, so `CleanUnit` can remove a deleted thread's directory. The installer
  relabels the user's folders as the user, never recursively as root. Never let
  the polkit rule allow `set-property` or `kill`: the unit starts root code. A server stopping ends its VMs with a stop job that ignores ordering
  (`ignore-dependencies`), not `KillUnit`: Firecracker has no SIGTERM handler.
- **The jailed root's `slots/` stays root-owned.** systemd creates each slot directory
  (`StateDirectory=`), owned by the user under root-owned parents, so the user can't swap one for
  a symlink before systemd binds it. The user's folders beside it (`images`, `layers`, `agents`,
  `claude`, `slot-map`) are theirs. A slot directory is made by its unit's first start, which the
  unit's `ExecCondition=` skips cleanly (no jailer, no Firecracker) because the VM record a boot
  writes before its start isn't there yet. A `Condition…=` check can't do this: systemd evaluates it
  before making the directory. Deleting a thread empties the directory and has
  systemd clean it (`CleanUnit`). The uninstall script empties the user's folders as the user
  (`runuser`) and only then removes the empty ones by name as root.
- **No Node code runs as root: the installer is a printed script.** `vm install-jailer` runs as
  the user and prints a POSIX sh script for `sudo sh`, with the account (from its passwd entry, checked again by the script with `id`), the pinned binaries' URLs
  and sha256s, and every file but the binaries baked in as literals, so it can be read before it
  runs and nothing the user's processes can change between printing and running is trusted. The
  script downloads Firecracker and the jailer itself as root and checks each against its pin, because
  they run as root and any copy in the user's files could have been swapped. It reads nothing from
  its environment or arguments, names every tool by its path, parses whole before it runs (one
  brace group: the script is the shell's stdin), and writes each file through a temporary file in
  the same root-owned folder. It saves the uninstall script beside the disks
  (`/var/lib/f10-vm/<uid>/uninstall`, which `vm uninstall-jailer` only points to): one printed by
  a later F10 Code could miss what an older install wrote. That script takes `--yes` or
  `--keep-data`, and stays with kept disks so they can be deleted later. Whatever prints the script decides what root runs: from an install
  the user can write, only reading it protects them. Detection
  ([`detectJailer`](../../packages/vm-firecracker/src/jailer.ts)) checks each part's owner and
  mode, and the root-owned per-user `VERSION`, written last, vouches for what the user can't read
  (polkit's folder). `VERSION` records the install format and both binaries' sha256s, so a new pin, not
  only a format bump, reads as `outdated`.
- **Rootless: a transient user unit.** Isolated and contained, each VM is a transient
  `f10-vm-<id>.service` in the user manager over D-Bus
  ([`systemdUnits.ts`](../../packages/vm-firecracker/src/systemdUnits.ts)), with the thread
  directory as its working directory. It starts through `env -i`: a unit inherits the user
  manager's whole environment (SSH agent, session bus, display), and the process an escape lands
  in must hold none of it. The same goes for keyrings: the user manager's units inherit the user's
  session keyring, which a process keeps across `setresuid`, so the unit has `KeyringMode=private`
  and the isolated launcher joins an empty session keyring as the VM's uid. Contained, it gets the jailed unit's sandboxing inside a user namespace
  of the user's own uid (a user manager namespaces only there), with only the thread directory
  writable and no `PrivateTmp=`, which would hide a T3 home under `/tmp`. Isolated, its only
  property is `UMask=0007`: every `VM_UNIT_SANDBOX` property breaks `newuidmap` in a user unit
  (no_new_privs, or the user namespace systemd makes), and the launcher's jail stands in for them.
  Where AppArmor blocks user namespaces (stock Ubuntu), systemd silently drops a user unit's mount
  sandbox, so `contained` refuses there (the probe's `containedSandbox`). It also refuses below
  Landlock ABI 9: running as the user, only `RESOLVE_UNIX` keeps it from connecting to the user
  bus (whose `StartTransientUnit` runs code as the user) and `docker.sock`, and only the signal
  scope (ABI 6) from signalling the user's processes. MainPID is the launcher's,
  not Firecracker's: nothing in the runtime reads it, and a stop ends the whole unit. A server
  inside the user manager orders its VMs `Before=` its own unit, so a shutdown stops them only after
  the server could hibernate them; jailed units order themselves `Before=user@<uid>.service` for
  the same reason. No user manager (a headless server without lingering) means no VM threads, at
  any level. VMs are outside the agent slice; their machine config bounds their memory.
- **Units get host paths, so the server runs on the host.** Either unit opens the files the server
  names (T3 home, images, thread directory) in the host's mount namespace. The Flatpak therefore
  starts its server outside the sandbox (`flatpak-spawn --host`,
  [`DesktopFlatpak.ts`](../../apps/desktop/src/app/DesktopFlatpak.ts)); a server that finds
  `/.flatpak-info` is inside one and reports `flatpak-sandbox` instead of starting VMs.
- **`vmRequireJailer` refuses anything below the strongest level.** While the jailer exists that
  is `jailed` (`isolated` once `vm:prove --ignore-jailer` has the server ignore it,
  `T3CODE_VM_IGNORE_JAILER`). The server turns it on the first time it sees a working setup, and
  only the user turns it off, behind a confirmation. While it's on, a start without a working setup
  fails with the install command. A disk never moves to a weaker level, whatever the setting: a
  thread whose disk is jailed or isolated refuses to start below that.
- **Two channels, both vsock.** The host reaches the guest agent
  ([`native/vm-agent`](../../native/vm-agent), vsock port 1024) to run commands, terminals and file
  copies, one connection per process. The agent runs as guest root to start processes as `agent`,
  so it refuses every peer but the host (CID 2); a guest process must never reach it. The guest reaches the host only through the proxy socket
  (`<vsock uds>_3128`). Firecracker turns a guest connect to _any_ host port into a connect to
  `<vsock uds>_<port>`, so listening on another such socket opens a new route for every guest.
- **What comes out of the guest is untrusted input.** That covers the transcript mirror pulled
  into `<T3 home>/vm/mirrors/<thread>`, pushed objects and refs, and tool output. `pull` keeps only
  regular files and directories and refuses absolute or `..` names; host code that reads the
  mirror must still parse it as untrusted.
- **VM units are stopped by recorded ownership only.** The record in each thread directory names
  the VM's unit and the server that owns it. At startup the runtime lists `f10-vm-*` units on the
  user manager, and `f10-vm-<uid>@*` units on the system manager where the jailed root exists, and
  stops only those whose record's server is gone; a unit no record names belongs to another T3
  home and stays. Servers that share a T3 home share `vm/threads` and `vm/slots`, and all of a
  user's T3 homes share the jailed root and its slot map (VM ids include the state directory's
  hash); `ensure` refuses a VM another live server runs.

## Jailed VMs' own uids

A jailed VM's Firecracker runs as a uid of its own, so an escape that also gets out of the chroot
reaches neither the user's files nor another VM's. The install reserves the uids
([`jailerScript.ts`](../../packages/vm-firecracker/src/jailerScript.ts)); the runtime gives them
access ([`vmAccess.ts`](../../packages/vm-firecracker/src/vmAccess.ts),
[`vmSlots.ts`](../../packages/vm-firecracker/src/vmSlots.ts)).

- **The uid is text: `<prefix>%i`.** systemd can't do arithmetic and the jailer takes only a
  number, so the template glues the user's 5-digit prefix to the instance, a 5-digit slot
  (`renderJailedUnit` in [`jailer.ts`](../../packages/vm-firecracker/src/jailer.ts)). The polkit
  rule admits only 5-digit instances, and that alone bounds every uid the user can start to their
  own block of 100,000. No root code computes or checks it, so never loosen the rule's pattern.
- **The block is reserved system-wide.** The install picks the user's prefix in systemd's unused uid
  band, under a lock, records it in the root-owned registry `/var/lib/f10-vm/uid-ranges`, and skips
  any block holding a passwd or group id or overlapping an `/etc/subuid` or `/etc/subgid` range. It
  then adds the block to both files under `f10-vm-<user>`, which names no account, so `useradd` and
  container tools never hand those ids out and `newuidmap` grants them to nobody. Uninstall removes
  both. Both rewrites hold shadow-utils' own lock on the file (`<file>.lock`), as `useradd` does.
  Subid ranges served through NSS aren't seen. Detection reads a template whose prefix isn't the
  registry's as outdated.
- **A slot is a thread's for life.** Its uid then stays the same across restarts and hibernation,
  so its snapshot stays readable by it. The map is in `slot-map/`, a user-owned folder, because the
  jailed root is root's and the server never writes as root. It changes by rename under a `flock`
  held by a child process, so a server that dies never leaves it locked. A slot's directory is
  made under that lock as the slot is assigned, so there an entry without a directory is a deleted
  VM's whose slot never went back, and it is dropped. A slot is freed on **Delete VM**, once
  `CleanUnit` removed its directory (systemd replies before its removal ends, so `clean` waits for
  the unit to leave `maintenance`); a directory no entry names never goes to another thread.
- **Files stay the user's; the VM gets ACL entries only while it runs.** `User=` is the user, so
  systemd never chowns anything (store inodes are hard-linked into every slot), and the server
  reads, moves and deletes everything without root. Before the unit starts, the server adds entries
  for the slot's uid: traverse on the slot directory and `hibernation/`, read-write on the disk and
  the logs and snapshot files it pre-creates, and `run/`. Every stop and failed launch strips them,
  and so does a later server reaping a dead one's VMs: the record is written before any grant, and
  only records say which slot is whose, as another T3 home's VMs share `slots/`. A grant is never
  left for a stopped VM, even through a hard link. The record and snapshot inputs get no entry: the
  VM can't rewrite them.
  Store copies, layers and setup images are `0444`, readable only through the slot directory,
  which is the gate; never grant on a hard-linked store file, whose ACL every slot linking it
  shares. A setup build VM takes a slot of its own and gets its writable output too, revoked before
  the image moves to the store. Anything new the VM must use needs an entry here, or it fails only
  under the jailer.
- **`StateDirectoryMode=0710`, not `0700`.** systemd chmods the slot directory on every start, and
  with an ACL the group bits are the mask: `0700` would mask the VM's `--x` away. Revoking leaves
  `group::---` and `mask::---`, so that chmod never opens the folder to the user's group. A new
  slot directory has no ACL, so each boot revokes before anything goes in.
- **`run/` closes before the guest runs.** Firecracker binds its sockets there as the VM's uid, and
  the server connects to them as the user. A VM that could still write `run/` could swap
  `api.sock` for a link to one of the user's sockets and have the server talk to it. Once both
  sockets are bound, and before the guest runs (before `startGuest`, or between `loadSnapshot` and
  the resume), the server checks with `lstat` that each is a socket the VM's uid owns, then takes away
  the VM's write access (`restrictRun`). The unit's `UMask=0007` and `run/`'s default ACL give the
  user access to those sockets; the server's proxy socket is `0770` so the VM's inherited entry
  applies.
- **Rejected:** `DynamicUser=` (the state moves under root's `/var/lib/private`, and a changing uid
  means recursive chowns), a user or template file per slot, a root launcher mapping threads to
  uids (new root code), and a shared group (Firecracker drops supplementary groups).

## Isolated VMs

An isolated VM's Firecracker runs as a subordinate uid and gid of the user's, one per slot, with no
groups, capabilities or other ids mapped, so an escape reaches neither the user's files nor
another VM's. It needs no root setup on Fedora: `newuidmap`/`newgidmap` grant the user's own
`/etc/subuid` and `/etc/subgid` lines.

- **Ids from the top of the range.** Slot `n` runs as `start + count - 1 - n` of each range, which
  the launcher computes the same way from `--slot`. That doesn't keep them apart from rootless
  Podman, which by default maps the whole range (container uid `k` is `start + k - 1`), so with
  65,536 ids container uid 65534, `nobody`, is slot 2's VM uid. Such a container process shares
  the uid and nothing else: it reaches a slot's files only where the container binds in a host path
  leading to them, and the VM's process only from the host's PID namespace (`--pid=host`). Slots stop at half the smaller range; a VM holding a slot the range no
  longer allows refuses to start. Fewer than 65,536 ids means `contained`, with a `usermod` command
  for a free range as the fix.
- **The launcher stages the slot as the namespace's root, the user.** bwrap's `--bind-fd`
  re-resolves `/proc/self/fd/N` after the uid switch, so it can't hide the path; binds are made
  before the uid drops. The VM's uid never resolves a path under `$HOME`, so nothing goes on the
  home's ACL. The slot directory still gets the [same ACL entries](#jailed-vms-own-uids) as a jailed
  one, with the same `restrictRun` before the guest runs.
- **`run/` starts empty every time.** Under Landlock, Firecracker can't unlink a stale socket, so the
  launcher removes everything in it but folders before Firecracker starts (and makes
  `hibernation/`).
- **Slots are the T3 home's, their map the user's.** Slots live in `vm/slots`, so isolated VMs link
  the home's own images, drives and layers without store copies. The map is in
  `$XDG_STATE_HOME/f10-vm/isolated-slots` because the subordinate ids are the user's: every T3 home
  (a `vm:prove` home beside the app's) takes slots from it, so no two VMs share a uid. Each entry
  names its home's slots folder, and an entry whose slot directory is gone (its thread deleted, or
  its whole T3 home) is free to take.

## Layout

A VM root holds the thread directories and the stores their boot files are hard-linked from. The
T3 home's root is `<T3 home>/vm`, with `threads/<thread>` contained and `slots/<slot>` isolated.
The jailed root is
`/var/lib/f10-vm/<uid>`, with `slots/<slot>`, named by the unit's instance because systemd makes it,
and its own copies of the image, agent and Claude drives (`storeCopy`) and its own `layers`,
because hard links can't cross file systems. A jailed boot removes copies no thread links that
are over an hour old and aren't the current copy of its own source, so copies of a swept image
folder follow it. Mirrors and the proxy CA stay in the T3 home at every level. Firecracker sees
the thread directory as `work` in its working directory: the jail root jailed or in the isolated
jail, the thread directory itself contained, which holds a `work -> .` link the launcher makes. Every path it is given (`VM_WORK` in
[`jailer.ts`](../../packages/vm-firecracker/src/jailer.ts)) is relative and starts there, so all
levels share one launch path, and snapshots record the same paths in each.

A disk only moves up a level, on its next start. Contained to isolated is a rename into the slot
(`moveIntoSlot`), on one file system. Installing the jailer setup moves a contained or isolated VM
(`moveToJailed`): its sparse data disk is copied, its layer adopted by the jailed layer store (whose
link count still guards it), its hibernation snapshot dropped, and its old directory removed. A VM jailed before slots existed
kept its directory in the jailed root's `threads/<vm id>`, which only root can remove: its first
start takes a slot, has the slot's unit make the slot directory as above, then moves
the contents in by rename (`moveIntoSlot`), keeping the inodes and mtimes a snapshot's inputs
record, so a hibernated VM still restores. The emptied folder stays until uninstall. There is no move back:
the saved uninstall script deletes the jailed root's disks, or with `--keep-data` leaves them for a
reinstall.

## Wire shape

A VM launch is the existing `worktree` workspace strategy plus `isolation: "vm"`, or `root` plus it for a
VM on the project folder's checkout (`isVmWorkspaceStrategy`), and a VM thread carries
`isolation?: "vm"` on its app thread and shell. A `root` VM thread's branch is the user's: it is
never created, renamed, or deleted by the launch.
Never add a `vm` member to `workspaceStrategy`, `workspacePreparation`, `ThreadEnvMode`, or any
other existing union. Older clients skip unknown event and turn-item types and ignore unknown
struct keys, but fail on a known event whose payload holds an unknown union member. The
unmodified mobile app is the client **Worktree means VM** exists for, so it must keep decoding VM
threads and their runs. New event types and new optional fields are fine. Clients with VM threads
send `isolationChosen` on `launchThread`, which exempts their plain worktrees from the setting; a
launch without it (an older client, an agent, a scheduled task) still gets it.

`isolation` is set by the server when a launch creates or claims an empty thread, and never
changes. `withCreationProvenance` strips it from client `thread.create` and
`thread.metadata.update` commands. A VM thread's branch is the only ref its guest may push, so it
changes only through the launch's own updates, which carry `isolation`; any other branch change is
refused.

## Fail closed

- **A VM thread has no host checkout, and null means "project root".** Its `worktreePath` is
  null, which most server and client code reads as "use the project root". Any host feature that
  reaches a thread's folder must check `isolation` first and refuse; otherwise it acts on the
  user's host checkout, the data the VM keeps out. Clients resolve a thread's host folder with
  `threadHostCheckout` (client-runtime). `refuseInVmThread` in the orchestrator is the
  pattern, and host Git actions, previews, asset URLs, devices, handoff and fork follow it. When
  the thread can't be read, treat it as a VM thread.
- **A VM thread's checkpoints live in its guest.** Capture, diff, and restore run Git in
  `/workspace` through the VM handle
  ([`VmCheckpointStore`](../../apps/server/src/vm/VmCheckpointStore.ts)). Callers pass
  `vmCheckpointScope`, whose folder is a per-thread key no host path matches, so a VM scope can
  never reach the host checkout and threads don't share checkpoint locks. Reads never create a
  disk; **Delete VM** takes the snapshots with it and marks the thread's checkpoints missing
  (`checkpoint.discard`), so a rewind past it keeps only the conversation.
- **A VM thread's files are read in its guest.** Clients pass `vmWorkspaceCwd(threadId)` as the
  file RPCs' `cwd`, a key no host path matches, and `ws.ts` routes it to
  [`VmWorkspaceFiles`](../../apps/server/src/vm/VmWorkspaceFiles.ts) instead of the host's
  services. It refuses a thread that isn't, or can't be read as, a VM thread, checks the client's
  path on the host, and runs one command in the guest per request (two for a regex search), with
  the path as an argument, never script text. Writes are refused. Like a checkpoint diff, it wakes
  a hibernated VM, but it refuses a stopped one rather than boot it for a restored Files tab, and
  never makes a disk. A name search reuses the guest's file list for a few seconds, since no
  watcher sees into the guest. Client code that turns a file panel's `cwd` into a host path (open
  in, download, previews by path, markdown images) must check `vmWorkspaceThreadId` first; a
  thread whose VM is chosen but not started has no guest and gets no files at all. Asset URLs for
  a VM thread's absolute media paths are refused on the server.
- **VM support is a provider capability.** Launch (`ThreadLaunchService.resolveWorkspaceIsolation`)
  and every runtime policy resolve check the instance snapshot's `supportsVmIsolation`, never the
  driver; a run whose provider lacks it fails visibly. Right after the server starts, a snapshot
  is a placeholder until its first check (a probe): command decisions let it through, and the
  launch and the turn start wait for the check (`awaitProviderCheck`), so no decision does I/O. An adapter that declares it must branch on
  `runtimePolicy.isolation === "vm"` and then spawn only through the VM handle, pass an allowlisted
  environment (never the instance's), hand the guest nothing that names or comes from the host
  (paths, launch arguments, settings files) except the user config below, read guest state only
  from the mirror, and skip host process tracking. The Claude
  adapter's [`ClaudeVm.ts`](../../apps/server/src/orchestration-v2/Adapters/ClaudeVm.ts) is the
  reference. Its session shadows the adapter's readers of the host's Claude config with VM
  stand-ins in one typed destructure (`hostClaudeReads`); a new host read in the session must
  join it, since nothing else keeps it from a VM thread. One host read stays outside on purpose: bypass availability (a host ban on bypass still downgrades a VM thread's bypass request, and the downgrade respects a host auto ban). An instance whose credential the proxy can't serve (custom endpoint, Bedrock,
  Vertex, a key helper) must not declare it, and the guest's placeholder and the proxy's
  credential come from one decision (`claudeVmCredentialSource`), or the API rejects the turn.
- **The user's config crosses only as a read-only copy of three things, and only while
  `syncUserConfig` is on** ([`claudeUserConfig.ts`](../../packages/vm-firecracker/src/claudeUserConfig.ts)):
  the instance's config folder's `CLAUDE.md`, `skills/`, and the folders of plugins installed
  for the user that its `enabledPlugins` turns on. The guest reads these anyway as the user's
  instructions; `settings.json` never crosses, since its hooks run commands, its permissions
  widen what the agent may do, and its env values hold secrets. Of it, the host reads only
  `enabledPlugins`, to pick plugin folders, and hands the guest none of it: the guest's Claude
  loads each as a plugin folder (the guest command's shell adds one `--plugin-dir` per folder),
  not as installed plugins, which would need the settings file and the host's install paths. A
  link is followed only within the skill or plugin it is in, `skills/`, `plugins/` and
  `CLAUDE.md` count only as themselves (not links), and settings files, credentials, history and
  `.git` stay out however they're reached. Everything the guest gets this way the agent can send out through its routes, which the
  setting's description and the user guide say.
- **A VM request never becomes a host worktree.** Launch fails when the server, project, or
  provider can't run a VM, and the web composer refuses to send. `worktreeMeansVm` counts as on
  when the settings can't be read and the server can run VMs. Code that rebuilds a strategy, such
  as the scheduled-task editors (`scheduledTaskWorkspaceStrategy`), must carry `isolation`.
  `vmThreadsOnly` implies `worktreeMeansVm`; it refuses other launches in `resolveWorkspaceIsolation`
  (an empty thread starts no agent, so it passes) and, since a host thread can get a turn without
  any launch (a message, a delegated child sharing its parent's folder, a handoff, a rollback),
  every non-VM turn in the runtime policy. Both fail closed when settings can't be read. MCP
  refuses a VM request bound for a linked environment (`McpToolAccess.routed`): a peer that
  predates VM threads drops the unknown field and starts a host worktree.
- **Defaults refuse.** `VmRuntime` and `VmThreadWorkspace` are `Context.Reference`s whose defaults
  fail, and the proxy policy denies everything when the thread or settings can't be read. The one
  deliberate exception: a terminal whose thread shell can't be read opens on the host, as before,
  because the terminal belongs to the user, not the agent.

## Guest proxy

[`VmProxy`](../../packages/vm-firecracker/src/VmProxy.ts) answers every guest connection, with the
policy from [`VmNetworkProxy`](../../apps/server/src/vm/VmNetworkProxy.ts).

- **Deny by default.** Routes are keyed by host name (`api`, `git`, `mcp` under `t3.internal`).
  Any other host, any path or method a route doesn't serve, plain HTTP to an allowlisted host, and
  a `CONNECT` that fails a check get a 403 and a blocked-request event. Routes check the
  normalized path and forward that path. A new route is a new hole in the VM: give it its own
  deny rules and tests in `VmProxy.test.ts`.
- **The connection names the thread.** The thread comes from the VM whose socket the connection
  arrived on, never from request content, and its policy is read on every request, so allowlist
  edits and branch changes apply at once.
- **Credentials are injected on the host.** The guest holds only a placeholder. Routes drop the
  guest's `authorization`, `x-api-key` and cookies (the MCP route also `origin`, `forwarded` and
  `t3-*` headers) and add the real credential per request. No credential, token, or host
  environment variable goes into the guest, its disk, or a response. A host that echoes request
  headers would show one to the guest; responses aren't scrubbed.
- **The allowlist comes from server settings only.** `vmNetworkAllowlist` is an environment
  default plus project overrides, and changing it needs `providers:manage`. Never back it with
  `t3.json` or anything else in the repository: the guest edits and pushes repository files, so
  that would let the agent widen its own sandbox.
- **`CONNECT` reaches only public addresses of allowlisted names.** Port 443 only; never IP
  literals or `*.t3.internal`. The name is resolved once, refused if any address is local
  (`isLocalAddress`), and dialed only at the checked addresses so a rebinding answer can't slip
  in. A tunnel is plain TCP unless its host has a credential.
- **TLS is intercepted only to add a credential** (`vmNetworkCredentials`, stored like the
  allowlist, its values in the secret store like MCP variables). The proxy ends the guest's TLS
  with a leaf from its CA and re-sends each request over a new, verified connection to the
  addresses the `CONNECT` checked. The credential belongs to the `CONNECT`'s host, so a request
  whose `Host` names another (a shared CDN or virtual host) is refused, and the policy is read per
  request. The CA's key stays in `<T3 home>/vm/proxy-ca.pem`, shared by servers on that home so a
  VM one restores trusts what another signs. The guest fetches the certificate from
  `ca.t3.internal` at boot (`t3-ca-setup`) into a system bundle that links into `/run`, and
  clients that ship their own roots get it through `VM_GUEST_PROXY_ENV`.
- **The git route serves the thread's repository and takes pushes to its branch only.** It serves smart HTTP only (the dumb
  protocol would serve the object store as files), hides every ref outside `refs/heads` and
  `refs/remotes`, and speaks protocol v0 on purpose: v2 lets a client fetch a
  hidden checkpoint commit by id. Push policy (the thread's branch read at push time,
  fast-forward only, no deletes, `fsckObjects`, a size cap) runs in T3's own hooks directory, written for each
  push; Git silently skips a hook it can't execute, so the route refuses pushes when it can't.
  A push to a branch checked out in the project folder updates that work tree (`updateInstead`,
  which Git refuses over uncommitted changes); one checked out in any other work tree is refused.
  Checking out the guest's commit runs the filters its `.gitattributes` picks, and Git LFS fetches
  from a URL its `.lfsconfig` names, so the hook refuses it while the repository's config defines
  any filter.
  Hooks the repository's config defines (`hook.<name>.command`) run outside `core.hooksPath`, so
  the route turns each one off by name; a guest's push must never start the user's hooks.
  Only the upstream push, to the remote a `git push` there would use (`origin` unless
  `pushRemote` or `pushDefault` names another), gets the host environment: the post-receive hook
  reads it from a file in that push's hooks directory, so receive-pack and the processes it starts
  never hold it.
- **User MCP servers run on the host, one process group per thread.** `mcp.t3.internal/servers/<name>`
  reaches the environment's stdio server `<name>` only while it is opted into VM threads
  (`vmThreads`, off by default, set with the server like its command) and on for the thread, read
  per request; anything else is a 403 like an unknown host. The path must be exactly one valid
  server name, so it can't name a T3 route. A project's own server of that name is another command
  and doesn't carry the opt-in. [`VmUserMcp`](../../apps/server/src/vm/VmUserMcp.ts) relays the
  guest's streamable HTTP to the server's stdio with the MCP SDK's HTTP transport and spawns it
  from the config the thread's session resolved, in an empty folder of its own (a VM thread has no
  host checkout) and a process group of its own, so wrappers such as `npx` go with it. A guest
  controls when processes start: only an `initialize` the SDK would accept starts one, one at a
  time per thread and server, after signalling the one it replaces, and only a few a minute. The
  process ends with the session, the opt-in or command (checked again once it has started, so a
  change during the start isn't missed), or the VM leaving `running` for `stopping`, `stopped` or
  `absent`; not on `starting`, since a restored guest's Claude already runs then. Closing signals
  the group and doesn't wait, so no guest request waits on another process exiting. Its command
  and environment never reach the guest, which gets only the URL (`ClaudeVm.ts`). HTTP servers
  aren't offered: their credential would need its own route.

## Project layers

A thread's `/workspace` is an overlay in the guest: a read-only squashfs of the project's
repository with a checkout (`vdc`, the project layer) below, the thread's data disk (`vdb`) above.
A project's threads share its layers in their VM root's `layers`, so a thread's disk holds only what
it changes. The store is [`projectLayers.ts`](../../packages/vm-firecracker/src/projectLayers.ts).

- **A layer holds only what the git route serves.** The host builds it by fetching through
  upload-pack with the route's hidden refs, never a local clone or a copy of `.git`. The build
  runs with no system or user config, so no hooks or filters, and it leaves out anything that names
  the host. A change to what the route hides must change the build too.
- **A disk is bound to its layer for life.** An overlay's upper layer is only valid over the lower
  layer it was made over, so a layer never changes once built. Each thread directory holds a hard
  link to its layer (`layer.sqfs`), made before the data disk and removed after it. New disks get
  the newest layer until it is a week old; after that a new one is built, and existing disks keep
  theirs.
- **The link count is the reference count.** A sweep removes a layer's name in the store only when
  it is the last name (link count 1) and new disks wouldn't get that layer. Removing a name can't
  take a layer from a disk that links it, so nothing drifts or needs reconciling after a crash.
  Servers sharing a T3 home need no shared lock either: `link` retries once if another server
  swept the layer first. Don't add counters, database rows, or copies of layers.
- **The host never parses a disk the guest wrote.** Data disks are never mounted, checked, or
  compacted on the host (no `e2fsck`, `debugfs`, or hole punching). Firecracker has no discard, so
  disks only grow until **Delete VM**.

A project's setup (the repository's `.f10/vm-setup.sh`, then the project settings'
`vmSetupScript`) changes the guest's root, not `/workspace`, so it gets an image of its own in the
same store, apart from the layers (`setup.img` in the thread directory), which threads mount at
`vde` and `t3-init` lays over the image's root before systemd starts.

- **Setup runs in a VM, never on the host.** A setup image is made in a VM of its own
  (`runSetup`), booted with `t3.setup=build`: its guest agent runs commands as root, and `t3-setup`
  runs both scripts in a chroot over an overlay whose upper is on a scratch disk, then writes that
  upper as squashfs onto a raw writable drive. Its proxy connections carry `setup`: the thread's
  allowlist and credentials, and no route but the CA's, since the result is shared and must hold
  nothing of the thread that built it. The settings script comes from the server's settings only,
  like the allowlist.
- **The host never boots a thread's VM as a setup build.** Only the host sets `t3.setup=build` on
  the kernel command line, and only for `runSetup`'s VM; that boot alone runs the guest agent as
  root. The chroot gets none of `/run` but the CA bundle, so systemd's and D-Bus's sockets can't
  start processes that outlive it, and its PID namespace ends every process it left.
- **A setup build holds only its setup's lock.** It runs for up to the setup's and the capture's
  timeouts, so other disks of the repository, and Delete VM's sweep, don't wait for it; the
  repository's lock covers only listing, linking and sweeping.
- **Nothing of a setup comes from a thread's branch.** A setup image is shared by every branch's
  threads, so a branch that could change it would reach the others' VMs as root. The committed
  script, and the `/workspace` it runs in, come from the commit checked out in the project folder,
  which a thread can change only through a push the git route accepts for that folder's own
  branch. A thread's layer is still its own branch's; the two only share a repository.
- **A setup image is untrusted guest output, for its project's guests only.** The host never mounts
  or reads it: it cuts the file to the length the guest reports and hands it to later guests of
  the same project as a read-only drive. A project's setup can change anything in its own guests,
  T3 Code's units included: root in the guest is within the project's grant, and nothing on the
  host trusts a guest. `t3-setup` still restores the link to the bundle with the proxy CA, which
  `update-ca-certificates` replaces, so an ordinary setup doesn't break credentialed hosts. Its
  key holds the project, so projects on one repository, with their own network policies, never
  share one.
- **What a setup image is made of is its name.** It is named with SHA-256 hashes of the image it
  was made over (its inputs and the file's identity, which a local rebuild changes) and of the
  project, that image, the committed script's blob and the settings script; a new disk gets the
  newest fresh one with its hash, so a change to any of them makes a new one. A project with
  neither script gets no setup VM, no extra drive and the plain boot arguments. Its store, link
  count and sweep work as a layer's do, per setup key: servers sharing a T3 home with other images
  each keep the newest fresh setup image over their own.
- **A setup image is only booted over the image it was made over.** Unlike `/workspace`, the
  root's overlay keeps nothing, so a disk is not bound to its setup image: a cold boot over an
  updated image first links the project's setup image for it, made then if needed. The image a
  thread's link was made over is found from its name in the store, so a thread whose project is
  gone still boots while the image is unchanged. Otherwise a disk keeps the setup it was made
  with, and `/home/agent`, seeded from it on its first boot.
- **A failed setup replaces nothing.** A nonzero exit or the timeout stores nothing, and the start
  fails with the end of the setup's output; a disk never boots without the setup its project asks
  for, or with one made over another image.

## The VM image

An image is `rootfs.ext4`, `vmlinux` and `firecracker` in a folder of its own,
`<T3 home>/vm/images/<hash>` ([`guestImage.ts`](../../packages/vm-firecracker/src/guestImage.ts)).
The hash (`imageInputsHash`) covers what the files are made from: the guest files in
[`packages/vm-firecracker/image`](../../packages/vm-firecracker/image), which the server bundle
inlines, and the Firecracker and kernel pins. Each file's `<name>.inputs` records its share, so a
folder an interrupted download left half-made is completed, never booted.

- **A server only touches its own folder.** It computes the hash from its own guest files and
  boots, downloads into, or builds only that folder, so servers of different versions sharing a
  T3 home (the desktop app, `npx t3`, dev servers) never replace each other's image, and a dev
  server never boots one made from other guest files than its checkout's. The hash covers the pins,
  unlike CI's `rootfsInputsHash`, because servers with one root filesystem and different
  Firecracker or kernel pins would otherwise overwrite each other's pinned files.
- **A sweep removes folders nobody uses** ([`imageFolders.ts`](../../packages/vm-firecracker/src/imageFolders.ts)):
  one unused for 14 days that no thread links, except the two most recently used. A boot rewrites
  the folder's `last-used` before it links anything from it; that file's mtime (or the newest of
  the folder's, before its first boot) is when it was used. Thread directories hard-link
  `rootfs.ext4` and `vmlinux`, or jailed, the jailed store's copies of them, which are named from
  the source's identity, so those link counts say whether a VM holds the folder, hibernated ones
  included, as in the layer store. Servers sharing the home sweep it in the background at start and
  after each boot's mark, with no lock: the sweep moves a folder aside, checks it again there, and
  moves it back if a boot marked or linked it meanwhile; a sweep that finds something another left
  aside settles it the same way. A boot whose mark finds no folder fetches it again, or on a dev
  server reports it missing for `vp run vm:image`. The flat image servers from before image folders
  kept in `vm/images` itself is swept by the same rule, moved aside the same way; such a server
  downloads it again if it starts a VM afterwards.

- **Packaged servers download the root filesystem; nothing builds it on the host.** CI builds
  `rootfs.ext4` from the guest files and publishes it under their hash, which the server computes
  from its bundle, so the image it fetches is the one made for its own guest files
  ([release runbook](../operations/06_f10-release.md#vm-root-filesystem)). The server checks it
  against the published sha256. There is no local fallback: a packaged server needs no Podman or
  e2fsprogs for the image, and a failed download fails the VM start, which the next one retries.
- **Only packaged servers fetch it.** A dev server's guest files may be ones CI never built, so a
  missing folder makes its VM threads unavailable, and `vp run vm:image` builds the checkout's
  folder locally with rootless Podman.
- **The first VM start fetches it.** A home without any image doesn't make VM threads unavailable;
  the first start waits for it, so a home where nobody starts a VM never downloads one.
  Availability checks only report the missing image, so a client can say what the first start
  will do. Once the home has an image, a new version's folder downloads in the background, as an
  update.
- **There is one image, and it is the server's.** No setting points elsewhere, so every image a
  packaged server boots is one made for its guest files. Projects customize it with a setup run
  over it ([Project layers](#project-layers)), never with a replacement image the server can't
  keep in step with them.
- **VM starts wait for it.** A start holds while the image downloads and refuses one the server
  can't complete, so a guest never runs units or scripts from another server version.

Neither Claude nor the guest agent is in the image. Each VM boots with a read-only drive (`vdd`)
holding the agent from the server's own bundle, in `<T3 home>/vm/agents`
([`guestAgentDrive.ts`](../../packages/vm-firecracker/src/guestAgentDrive.ts)), and one (`vde`,
or `vdf` after a setup image) for one Claude version from `<T3 home>/vm/claude`
([`VmClaude`](../../apps/server/src/vm/VmClaude.ts)). A Claude update, or a T3 Code update that
changes only the agent, needs no new image, and the agent a VM runs is always the server's own.
A VM with Claude may get one more, after Claude's: the user's config ([Fail closed](#fail-closed)),
which `t3-user-config` mounts at `/opt/claude-user` and binds over the agent's `~/.claude` before
the guest agent starts.

- **A VM thread runs its instance's host version.** Host and VM threads then behave alike, and
  the provider's existing update path updates both. A release whose `manifest.json` doesn't list
  the server's Agent SDK among its tested versions, or can't be reached, falls back to the SDK's
  own pin, whose checksum ships with the server.
- **A release is trusted only with Anthropic's signature.** Its `manifest.json.sig` must verify
  against Anthropic's release key, pinned in
  [`claudeSignature.ts`](../../packages/vm-firecracker/src/claudeSignature.ts), before the
  manifest's checksum or tested versions are read. A missing (403/404) or bad signature, or a
  binary that doesn't match the signed checksum, blocks the VM start instead of falling back,
  since it may be an attack rather than an outage; other failures fall back to the pin. Anthropic
  signs releases only from 2.1.89 on
  ([setup docs](https://code.claude.com/docs/en/setup#binary-integrity-and-code-signing)), so an
  older host version runs the pin without asking for a signature. Drives made before signatures
  were checked have the old name (`<version>.sqfs`, now `<version>.verified.sqfs`); sweeps remove
  them, so none is ever booted.
- **The agent's drive comes before Claude's.** The guest's mount units name drives by order: a
  setup image comes between them, and the kernel's `t3.setup=` argument tells the guest it is
  there. VMs without Claude (the runtime's own tests) have no drive for it.
- **The user config drive is made at each boot and named by its files' hash.** It sits beside
  Claude's drives so jailed VMs copy both into one store, and a changed file is a new drive, so
  hibernation's inputs cold-boot a VM whose config changed. The guest's binds are read-only and
  sit over its own files, which return when a boot has no drive; the script never mounts onto or
  through a link the agent left in `~/.claude`.
- **Drives are named by version (the agent's by its hash) and never change.** Servers sharing a T3 home only ever add the
  same files. A VM opens its drive at boot and isn't bound to it like a disk to its layer, so a
  version no instance runs can be removed at any time without reference counting.

## T3 MCP in VM threads

- **Default deny.** A VM thread's MCP caller is marked `vm` (also when its thread can't be read),
  and a VM caller lists and calls only the tools in `VM_THREAD_TOOLS`
  ([`contracts/src/vm.ts`](../../packages/contracts/src/vm.ts), enforced in
  [`McpInvocationContext.ts`](../../apps/server/src/mcp/McpInvocationContext.ts)). The gate is a
  global visibility on the MCP HTTP transport, covering list and call, `tool_search`, `tool_call`,
  resources and prompts, plus a refusal in `McpToolAccess.routed`. Every tool, including any added
  later, is denied to VM threads until it is added there.
- **Add a tool only if it acts on the calling thread alone and reads nothing on the host.** Other
  threads, projects, files, previews, devices, settings, and forge credentials are all ways out.
  [`scripts/vm-prove.ts`](../../scripts/vm-prove.ts) checks from the guest that only these are listed.
- **The guest never holds a T3 token.** The guest's MCP config names `mcp.t3.internal` with no
  headers. For each request the proxy reads the thread's current MCP session and injects its token
  only if the registry says it was issued to that thread as a VM thread; a host-thread credential
  would open every tool.
- **The user's servers are a separate grant.** A VM thread's session keeps only the user servers
  opted into VM threads (`vmThreadMcpServerNames`), and the guest reaches them on their own route
  ([Guest proxy](#guest-proxy)), never through T3's server. `t3_mcp_server_update` can set the
  opt-in, so it must stay out of `VM_THREAD_TOOLS`.

## Hibernation

An idle VM, and every VM at server stop, is snapshotted into `<thread>/hibernation/` and restored
by its next start, so what the agent left running survives
([`FirecrackerVmRuntime.ts`](../../packages/vm-firecracker/src/FirecrackerVmRuntime.ts)). Its
memory then belongs to one moment of its data disk.

- **A snapshot is used once and never outlives a cold boot.** Restoring memory over a disk that
  moved on since corrupts the guest's file system. `vmstate` alone makes a VM restorable: it lands
  by rename when complete and is deleted at load, before the guest runs. `memory` stays as the
  file the running VM's next diff snapshot writes into, never restorable without a new `vmstate`.
  A cold boot, and every stop but a hibernate, deletes the whole directory, and a boot never
  restores over a disk it just created; anything that rewrites the data disk in place must delete
  the directory first.
- **A restore resets vsock.** It drops guest agent connections and guest connections through the
  proxy socket (so does starting any snapshot, made or not: a VM that runs on after one reattaches
  its persistent processes), so an idle VM hibernates only when it has neither: agent connections hold runtime
  leases, and the proxy counts connections. A new channel across vsock must be counted the same
  way, or hibernation silently cuts it. The exception is a persistent process (VM Claude): its
  agent session is detachable, so it holds a lease only while awake and is reattached by id after
  a restore, and connections to `mcp.t3.internal`, only ever Claude's, don't count either (its
  `subscriptions/listen` stream and a user server's event stream stay open for as long as it
  runs). A user server's host process ends with the VM's running, so a restored guest starts a
  new session with a new one. A cold boot or any
  non-hibernating stop ends it, and so does an agent restart, so the agent's unit kills
  everything it started. A server stop kills guest sessions after `sync`, before the
  snapshot, because restart recovery re-runs interrupted turns.
- **A restore keeps the boot's config and reopens its files by path.** Each boot records what it
  ran over ([`hibernationInputs.ts`](../../packages/vm-firecracker/src/hibernationInputs.ts)), and
  a different input cold-boots. A new drive, boot argument, or machine setting goes into that
  record, or a restore silently ignores a change to it.
- **Firecracker sees only relative paths, and its boot files are hard links.** It starts with just
  its API socket and log, and every boot and restore configures it through the API, so the paths
  it stores in a snapshot are relative to the thread directory, its working directory. The
  thread directory links the kernel, rootfs and drives, so a hibernated VM restores over exactly
  the files it booted with while image and drive updates replace theirs; a cold stop and
  **Delete VM** drop the links. Everything under a VM root must therefore share a file system.
  The host reaches `run/` through a short link in the runtime directory (the Unix socket path
  limit). The serial console goes to `serial.log`, written by Firecracker and capped per process
  by its rate limiter, not read by the server.
- **The server's stop never waits on a VM's stop job.** At shutdown that job queues behind the
  server's own unit, so waiting deadlocks until systemd kills the server; after the snapshot the
  server kills the unit instead. SIGHUP (closing terminals, session scopes) stops the server like
  SIGTERM, or Node's default exit would skip hibernation.
- **The guest clock stops while hibernated.** The guest agent steps it to the host's clock
  (`/dev/ptp_kvm`, built into the guest kernel) when Firecracker's VMClock device signals the
  restore through `/dev/vmclock0`, before the host's first command; `phc2sys` in
  `t3-clock.service` keeps it there between restores. The host never waits for the step. A guest
  kernel, image or Firecracker without these devices still boots and restores, with a clock behind
  by however long it slept until `phc2sys` catches it, or for good without it.

## VM state is derived, not persisted

`VmRuntime.state` derives a thread's VM status (absent, stopped, starting, running, stopping, and
why the last boot failed) from its directory and the live Firecracker process, and clients stream
it with `subscribeVmState`. There are no orchestration events for it. A VM changes state without
any command (idle hibernation, crashes, host reboots, startup reaping), so a persisted status
would be wrong after each of them until something reconciled it. A derived value can't disagree
with the process.

**Delete VM** is `ThreadManagementService.deleteVm`, behind a guarded RPC. It refuses while the
thread has an active run, keeps the thread and its mirror, and dispatches nothing; the next
`ensure` recreates the VM, and the next Claude turn resumes from the mirror. It leaves a `deleted`
file in the thread's directory in the T3 home, also for a jailed VM, whose slot is freed, so the state tells a deleted VM from one never made without
clients reading the thread's history; thread deletion passes `forget` and leaves nothing.
**Stop VM** (`stopVm`) takes the same lock and refusal and only stops the VM, dropping a
hibernated one's snapshot: the way back from **Hibernated** that keeps the disk. Archiving stops it
too, under the same lock but deliberately without the refusal, since the archive is already ending
the turn and waiting on it would leave the VM running. Thread deletion queues
a `vm.delete` outbox effect, which is safe to replay after process loss.

## Proving a change

`vp run vm:prove` starts a throwaway server, runs one real Claude turn in a VM thread, then probes
from inside the guest through the thread's VM terminal: host files, network, allowlist,
credentials, push policy, MCP, hibernation (with a 1-minute idle timeout, so it takes a few minutes), and shutdown. Run it after changing the runtime, proxy, git route,
guest image, MCP allowlist, or a provider's VM mode. It needs KVM and an image from
`vp run vm:image` on the temporary directory's file system, since threads hard-link it
(`--images` names the `vm/images` folder holding it; on a tmpfs `/tmp`, build one there with `--base-dir`), and spends one cheap Claude
turn. From `~/.f10/userdata` it copies only the chosen instance's settings and secrets,
read-only; it also reads that instance's Claude login and `gh auth token` to search the guest for
them, and never prints them. Pass `--claude-instance <id>` for a signed-in Claude
instance (default `claudeAgent`). It exits 0 when every check passed, 1 when one failed (an
isolation gap), and 2 when it couldn't run. Replay (dev) can't run in a VM, so there is no free
variant.

Proxy and git route policy tests run without KVM; tests that boot a VM are gated on KVM and the
image.
