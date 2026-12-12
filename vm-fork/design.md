# Rejected alternatives

Why [VM threads](../docs/internals/18_vm-threads.md) are built the way they are.

Each was weighed before v1. Revisit one only when its reason no longer holds; open work is in the
[roadmap](roadmap.md).

- **E2B or Kata Containers instead of raw Firecracker.** Both expect root-run infrastructure (E2B's
  orchestrator, Kata's containerd) and give the guest a TAP network device, the opposite of the
  no-NIC guest behind our own proxy. libkrun runs rootless with vsock networking (TSI), but offers
  weaker policy hooks than a proxy we own. E2B's snapshot templates and its guest agent `envd` are
  the references for fast starts and a T3 guest agent.
- **A guest network device (TAP and NAT).** It needs root or `CAP_NET_ADMIN`, reaches the host and
  LAN unless every path is firewalled, and filters by IP address instead of host name.
- **A userspace network stack over vsock** (the `gvisor-tap-vsock` approach). It gives full TCP and
  UDP without root, at the cost of another component, guest network setup, and host-name filtering
  through DNS or SNI inspection. It is the upgrade path if proxy-only networking proves too
  limiting, behind the same host-side policy.
- **A shared workspace folder** (NFS, SSHFS; Firecracker has no virtiofs). Live sharing would be a
  large hole. The guest starts from the read-only project layer and fetches over the git route,
  and the host sees the work when it is pushed.
- **Per-thread disk copies for workspaces** (reflinks, or a full copy of a template disk). Reflinks
  need btrfs or XFS, and Ubuntu installs ext4, also under its disk encryption. A full copy costs a
  whole checkout per thread. A shared read-only project layer under an overlay in the guest works
  on any host file system.
- **Block-level layering** (qcow2 backing files, dm-snapshot, a vhost-user-blk backend).
  Firecracker takes raw files only, dm-snapshot needs root, and a block backend adds a component to
  every disk read. A file-level layer can also be built from exactly what the git route serves.
- **Building a project layer's repository part in a VM.** The build reads only the host repository
  through upload-pack, as the git route does, with no config, hooks or filters. A VM would add a
  boot to every build and protect nothing the route doesn't already expose. Only a project's setup
  image, made by running the project's own commands as root, gets a VM, and only in projects that
  have a setup.
- **Compacting data disks on the host** (`e2fsck -E discard`, `zerofree`, hole punching). It parses
  a file system the guest wrote, with host tools, as the server's user. Compaction has to happen in
  the guest.
- **A mirror of the remote for the git route.** Serving the project's own `.git` needs no fetch
  credentials or mirror upkeep, works for projects without a remote, and lets a thread start from
  unpushed local commits.
- **sshd over vsock for exec and PTYs** (v1's transport). It needed no guest code to prove
  isolation, but cost an ssh client and a vsock proxy process per command on the host, keys on
  every disk, and OpenSSH on the host. The guest agent is a static Rust binary the server ships
  and hands each VM on its own drive, so it always matches the server and a new build needs no
  image rebuild. Its protocol carries process ids, so reattaching to a process after a restore can
  come later without a new transport.
- **Firecracker's jailer.** It starts as root once per VM, so it needed a root-owned systemd
  template, a polkit rule letting the user start exactly their own units, an SELinux module, a
  system-wide uid block, and copies of every boot file outside the T3 home. A setuid helper or a
  sudo rule to start it instead is custom root code or makes it sudo's child, out of the server's
  sight. Subordinate ids give each VM its own uid without root (`f10-vm-launch` with bwrap), and
  where the host restricts that (Ubuntu), the one root step installs only the launcher.
- **Other ways to give each isolated VM its own uid.** Isolated VMs run as a subordinate uid per
  slot, with their files left the user's and ACL entries for the VM while it runs. `DynamicUser=`
  or a static user per slot needs root, and a changing uid chowns the thread's folder, store files
  hard-linked into it included. A shared group needs the user in every VM's group, since
  Firecracker drops supplementary groups, and exposes group-readable files in `0750` homes.
- **Keeping VMs running across server restarts.** The proxy socket and every agent connection end with
  the server, so the turn in flight needs the resume path either way, and a VM with no server has
  nothing to idle-stop it. The server stop hibernates every VM instead, sessions or not
  ([hibernation.md](hibernation.md)): a diff snapshot writes only the pages the guest touched, a
  restore resets vsock just as the restart did, and a snapshot whose Firecracker or image changed
  cold-boots.
