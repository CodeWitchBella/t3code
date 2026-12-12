# VM threads roadmap

Open work for [VM threads](../docs/internals/18_vm-threads.md) on this fork. Remove an item when it ships; the
commit records how.

## Next, in order

1. **More MCP for VM threads**, each only once it can be scoped correctly: creating threads in the
   same VM or a new VM (children inherit isolation), read-only access to other threads and projects,
   forge tools through a policy, `html_preview` and `html_render`, `request_secret`, `t3_feedback`.

## Later

- **A VM can boot before its instance's version is known.** A VM that boots before its instance's
  first version check after a server start runs the SDK's pin.

- **VM launches are local only.** MCP refuses a VM request bound for a linked environment
  (`McpToolAccess.routed`), because a peer that predates VM threads would start a host worktree.
  Allowing it needs a peer capability check.
- **Untested surfaces.** The packaged desktop app, and the Flatpak installed and running VMs.
- **A VM turn's diff includes what it pulled.** Host turns leave out files a pull or merge
  brought in (`listAuthoredPaths`); VM turns count every change in `/workspace` as the turn's own.
- **Previews and dev-server detection** for VM threads, through the exec seam.
- **File links in a VM thread's chat** don't open; the Files panel, which reads the guest, could
  take them. Its files are also read-only and text-only there.
- **Starting a VM thread from uncommitted local changes.** **VM on current checkout** covers
  committed work only.
- **More providers.** ACP providers first (shared runtime), then Codex, which needs one app-server
  per VM.
- **Topology.** VM hosts other than the server's machine; the host-to-guest transport already sits
  behind `VmRuntime`.
- **CI.** `vm:prove` in CI on KVM-capable runners.
- **aarch64 hosts.** `aarch64-linux` outputs in `nix/flake.nix` (Firecracker, bwrap, `f10-vm-launch`
  and a guest kernel from Firecracker's aarch64 CI config), an aarch64 rootfs from CI, the guest agent
  built for aarch64, per-architecture pins in `guestImage.ts`, and an install script that accepts
  aarch64. Needs an aarch64 host with KVM to run `vm:prove` on. Untested so far: the image pins and
  the agent are x86_64 only.

## Speed, last

- **Snapshot-based thread creation.** Boot a template VM once, snapshot it, restore it per thread.
- **Auto-deleting idle VM disks.** The transcript mirror keeps the thread readable and the next
  message recreates the VM.
- **Surviving a server restart.** Reattach to running VMs with no turn in flight. Claude already
  survives a hibernate in its guest agent session; a server stop still kills it, since restart
  recovery re-runs interrupted turns. An idle session could keep it if the host recorded the session
  id with the snapshot.
- **Project layers.** A project gets a new layer once its newest is a week old, however far the
  repository moved, so a thread on a branch far from the layer's writes the difference to its own
  disk (about 135 MiB for `main` against a 9 MiB thread on the layer's branch in this repository).
  A second shared read-only layer for installed dependencies (`node_modules` and the like), keyed by
  the lockfile, would spare threads installing them.

## Blocked upstream

- **Disks only grow.** Firecracker's virtio-blk has no discard (its PR was closed unmerged in 2026),
  so files a VM deletes keep their space until **Delete VM**. Reclaiming it must happen in the guest
  (`fstrim` once discard lands), never by parsing a disk on the host.
