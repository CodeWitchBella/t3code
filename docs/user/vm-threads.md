# VM threads

A VM thread runs its agent in a virtual machine of its own, on the machine that runs the T3 Code server. The agent works on a clone of the thread's branch and can't read your files, use your logins, or reach your network. Use one for work on input you don't trust: issues from strangers, new dependencies, web content.

VM threads use [Firecracker](https://firecracker-microvm.github.io/), need a Linux server with KVM, and run [Claude](./providers-claude.md) only.

## What a VM thread isolates

- **Files**: The VM has its own disk holding a clone of the thread's branch at `/workspace`. Your home folder, Claude and T3 Code settings, other projects, and uncommitted changes in your project folder are not in it.
- **Logins and secrets**: No environment variable or credential from your machine enters the VM. T3 Code adds your Claude login to the agent's requests to Claude on the host, adds the project's [network credentials](#network-credentials) to requests for their hosts, and pushes upstream with your Git credentials on the host.
- **Network**: The VM has no network card and no DNS. Every request goes through T3 Code, which blocks everything except Claude, the project's repository, T3 Code's tools for the thread, [MCP servers you allow](#mcp-servers), and HTTPS to hosts on the project's [network allowlist](#network-allowlist). Your computer, your local network, and the T3 Code server are not reachable from the VM.
- **Agent configuration**: Claude gets no MCP server configuration, settings (`settings.json` holds hooks, permissions and environment values), login, or history from your machine, and none of the provider instance's launch arguments. Unless you turn off [**Your Claude config in VMs**](#your-claude-config), it gets a read-only copy of your `CLAUDE.md`, skills and plugins. The project's own `.claude` folder and `CLAUDE.md` come with the clone and apply.
- **T3 Code tools**: The agent can message you (`send_to_user`), hand back results (`t3_submit_output`), and wait for its own background work (`t3_background_wait`). It can't start, read, or control other threads, projects, previews, devices, worktrees, or settings, and your own [MCP servers](./tools.md) are available only if you [allow them](#mcp-servers).

## What a VM thread doesn't isolate

- **A flaw in Firecracker or KVM**: code that gets out of the VM lands in the Firecracker process on the host. How much it reaches there depends on the VM's isolation level, the stronger your host allows, shown under **Availability** in the VM isolation settings and in the VM badge's tooltip:
  - **Isolated**: Firecracker runs as a user ID of that VM's own, one of your subordinate user IDs (`/etc/subuid`), not as you, in a folder holding only that VM's own files, with no network at all, and with Firecracker's seccomp filters. Your home folder, your session's services and other VMs are out of reach. Like any user on the host, it can still read files everyone may read.
  - **Contained**, where the host can't isolate VMs: Firecracker runs as your user with no network. It can read your files but write only that VM's own folder. Code that also gets past its seccomp filters has the rest of your user's access.

  Either way, don't use a VM thread in place of a separate machine or user account.

- **Allowed destinations**: Anything in the VM can send what it reads, including [your Claude config](#your-claude-config) while it's handed to the VM, to the hosts on the allowlist, can make Claude requests on your account, which count against your plan or API credits, and can use the project's network credentials for anything their hosts allow.
- **MCP servers you allow**: The agent can call any tool of an [MCP server you allow in VM threads](#mcp-servers), with the credentials you gave it, and send what the tools return wherever the VM can reach.
- **Your repository**: The VM can fetch every branch of the project's repository, and its remote-tracking branches such as `origin/main` from every remote you've fetched (not tags, stashes or T3 Code's own refs). Its pushes to its branch land in your repository, and in your project folder's files when that branch is checked out there, and go on to your push remote as you, so treat that branch like one from an untrusted contributor, including any CI it triggers and any script in it you run.
- **Resources**: Each VM can use the CPUs, memory, and disk set in [settings](#settings), and a single push from a VM is limited to 1 GiB.

## Requirements

- A T3 Code server on x86-64 Linux. The VM runs where the server runs; any client can use it, locally or remotely.
- In the [Flatpak](./flatpak.md), the app's access to run programs on the host (`org.freedesktop.Flatpak`, on unless you removed it): its server runs VMs from the host, never from inside the sandbox.
- KVM: the server's user must be able to read and write `/dev/kvm`. On most distributions, add yourself to the `kvm` group (`sudo usermod -aG kvm "$USER"`), log out and back in, and restart the server. VM threads need no root access otherwise, except once on [Ubuntu](#isolated-vms-on-ubuntu).
- For the isolated level: user namespaces, Landlock, and 65,536 subordinate user and group IDs for your user in `/etc/subuid` and `/etc/subgid`. Fedora gives each new user these. If yours has none, **Availability** shows a `sudo usermod --add-subuids … --add-subgids …` command that adds a free range. Without them, VMs run contained where systemd can sandbox a user service and the kernel is Linux 7.1 or later (Landlock ABI 9), and otherwise don't start, with **Availability** saying why. Ubuntu needs a one-time root step first; see [Isolated VMs on Ubuntu](#isolated-vms-on-ubuntu).
- A systemd user manager: each VM runs as a systemd user service of the server's user, started through F10 Code's VM launcher, `f10-vm-launch`. Desktop sessions have one. On a headless server, run `sudo loginctl enable-linger "$(id -un)"` so it starts at boot and outlives your SSH sessions.
- `git` and `mksquashfs` (squashfs-tools) on the server's `PATH`, and `mkfs.ext4` (e2fsprogs) on the `PATH` or in `/usr/sbin` or `/sbin`. For the isolated level, also `setfacl` (the `acl` package).
- A Git project. Folders without Git and threads without a project can't start VM threads. In a [multi-repo project](./multi-repo-projects.md), the VM gets only the project folder's own repository.
- A Claude instance signed in with a Claude subscription or an Anthropic API key. Instances that use a custom `ANTHROPIC_BASE_URL` or router, Bedrock, Vertex, or an `apiKeyHelper` can't run VM threads.

Check **Settings → VM threads → Availability** to see whether the server is ready and, if not, what is missing. It checks again after a settings change, when an app connects, and when you open the model picker or refresh providers.

## The VM image

The first VM thread you start downloads the VM image from f10code.app, about 90 MB; the thread shows **VM · Downloading image** until it's done, and its first turn waits for it. **Availability** in the VM isolation settings says when the image isn't downloaded yet. The image goes in a folder of its own in `vm/images` in the server's home folder (`~/.f10` unless you changed it), using less than 1 GB of disk space:

- `rootfs.ext4`: the VM's file system (Debian with Node.js, Git, and curl), built by F10 Code's CI from `packages/vm-firecracker/image/Containerfile` for your version.
- `vmlinux` and `firecracker`: the VM kernel and Firecracker.
- `f10-vm-launch` and `bwrap`: F10 Code's VM launcher and the bubblewrap it jails isolated VMs with.

Every file is checksum-verified before it's used. When an update to T3 Code changes the image, the server downloads the new one into a new folder in the background, writing its progress to `build.log` there. A VM that starts during an update waits for it, and VMs already running pick up the new image the next time they start. **Availability** in the VM isolation settings shows an update in progress or a failed one; the next VM start tries again.

Servers of different versions on one home folder, such as the desktop app and `npx t3`, each use their own image folder. A folder no server has started a VM from for 14 days, and that no VM's disk still uses, is deleted, but the two most recently used always stay.

A development server run from a checkout (`vp run dev`) never downloads the image; it uses the folder for the checkout's image files, which `vp run vm:image` builds; run it again after changing them. `vp run vm:image` builds the file system with rootless Podman and e2fsprogs ([development runbook](https://github.com/pingdotgg/t3code/blob/main/docs/operations/00_development.md#first-checkout) for `vp`). It rebuilds only what changed (`--force` rebuilds everything, `--base-dir` builds into another T3 home), and also builds T3 Code's guest agent, which needs Rust with the `x86_64-unknown-linux-musl` target (`rustup target add x86_64-unknown-linux-musl`).

Claude isn't part of the image. A VM thread runs the Claude version its Claude instance has on your machine, so updating Claude for the instance updates it in VM threads too. If that version wasn't tested with your version of T3 Code, is older than 2.1.89 (the first version Anthropic signs), or can't be downloaded, the VM runs the version T3 Code was built with instead. T3 Code downloads each version from Anthropic once, checks that Anthropic signed it, keeps it in `vm/claude` (about 180 MB per version), and removes versions no Claude instance uses any more. A VM that's running keeps its version until it next starts. If a version's download isn't signed by Anthropic, or doesn't match what Anthropic signed, VMs that would run it don't start, and say why.

Every VM runs T3 Code's image; you can't swap in your own, but a project can add the toolchains it needs to it with a [setup](#project-setup). In a running VM only `/workspace`, `/home/agent`, `/tmp`, and `/run` are writable. On a checkout, Podman keeps the `node` base image the Containerfile names to speed up `vp run vm:image`; remove it with `podman rmi` to reclaim about 250 MB.

## Project setup

A project's setup installs what its VM threads need, such as compilers, language runtimes and system packages. It runs once over T3 Code's image, and the project's VM threads start with its result. Two sources run, in this order, both as root inside a VM of their own, never on your machine:

1. `.f10/vm-setup.sh` in the repository, as committed on the branch checked out in the project folder, whatever branch a VM thread works on. It runs with `bash` in `/workspace`, which holds that commit's files. A project folder with a commit no branch has fails the setup.
2. **Settings → Projects → (project) → VM threads → Setup**: shell commands stored in the server's settings, never in the repository. Changing them needs provider management permission.

```sh
apt-get update
apt-get install -y build-essential python3-dev
```

- The setup reaches the network like a VM thread, through the project's [network allowlist](#network-allowlist) and [credentials](#network-credentials), but not Claude, the project's repository, or T3 Code's tools. `apt-get` installs over HTTPS from `snapshot.debian.org` as of the image's build (`deb.debian.org` for an image built with `vp run vm:image`), so put that host on the allowlist.
- What it changes anywhere in the VM's file system (`/usr`, `/opt`, `/etc`, …) stays, read-only, in the project's VM threads. Files it puts in `/home/agent` become each new VM thread's starting home folder. Changes in `/workspace` and `/tmp` are dropped, and programs it leaves running are stopped when it ends. The agent runs as the user `agent`, so install where every user finds it, such as `/usr/local/bin`.
- While it runs, the VM thread's status says so. A setup that fails, or still runs after 30 minutes, fails the VM thread's start, which shows the end of its output. Fix it and send again; nothing runs without the setup in its place. Stopping or deleting the VM waits until the setup ends.
- A change to `.f10/vm-setup.sh` in the project folder's commit or to **Setup** runs the setup again for the next new VM thread, and so does a week passing. Changes to other files the script reads don't: change the script to run it again. Existing VM threads keep the setup they were made with until **Delete VM**, except after an update that changes T3 Code's image: their VMs then start with the project's current setup, run over the new image.
- A project with neither runs no setup.

Only the project folder's branch decides the setup, so an agent's change to `.f10/vm-setup.sh` on its own branch has no effect until it reaches that branch. A VM thread working on the project folder's own branch can push there, so treat its changes to the script like any other code you run.

## Removing the jailer

Older versions of F10 Code could run VMs under Firecracker's jailer, set up as root with `f10 vm install-jailer`. F10 Code no longer uses it: VMs run isolated or contained instead. If you installed it, first start each VM thread that ran jailed once, by sending it a message or opening its terminal: its VM then moves to `vm/slots` with its disk (a hibernated one starts fresh instead of resuming). A jailed VM only moves to the isolated level, so on a host that can't isolate VMs it doesn't start until the host can. Then remove the setup, as your user:

```sh
f10 vm uninstall-jailer | sudo sh -s -- --yes
```

It removes everything the jailer setup installed: the systemd service template, the polkit rule, the D-Bus policy file, the SELinux module, Firecracker and its jailer in `/usr/libexec/f10-vm`, the user IDs reserved for your VMs in `/etc/subuid` and `/etc/subgid`, and the old VM disks in `/var/lib/f10-vm`. `--yes` deletes those disks; with `--keep-data` instead, they stay in `/var/lib/f10-vm/<uid>` and the rest goes. With neither, it refuses while any are left. It leaves the [Ubuntu launcher setup](#isolated-vms-on-ubuntu) alone. Each user who installed the jailer runs it themselves.

## Isolated VMs on Ubuntu

Ubuntu restricts user namespaces with AppArmor, doesn't install `newuidmap` and `newgidmap`, and opens `/dev/kvm` only to the `kvm` group, so out of the box VMs can't run isolated there, and not contained either. **Availability** shows the command that sets it up, run as your user:

```sh
f10 vm install-launcher | sudo sh
```

`f10 vm install-launcher` runs as you and only prints a shell script; `sudo sh` runs that script as root, and F10 Code's own code never runs as root. To read it first, save it (`f10 vm install-launcher > install-launcher.sh`), read it, then run `sudo sh install-launcher.sh`. For a server run from a checkout, it's the `node` form, such as `node apps/server/src/bin.ts vm install-launcher | sudo sh` from the checkout. It installs the pinned launcher as `/usr/libexec/f10-vm/f10-vm-launch`, an AppArmor profile that lets that launcher make user namespaces, a udev rule that opens `/dev/kvm` to every user (as Fedora does, so each VM's own user ID can use it), and the `uidmap` and `acl` packages if they're missing. Run it again after an F10 Code update that changes the launcher. `f10 vm uninstall-launcher | sudo sh` removes it all but the packages.

The AppArmor profile lifts Ubuntu's user namespace restriction for more than VMs: any process of a user who starts the launcher can attach to it or join a user namespace it made, and so hold capabilities inside a user namespace. That's what every process can already do on Fedora and most other distributions. Its `/dev/kvm` rule likewise lets every account on the host use KVM, as Fedora does by default: each VM's own user ID has no groups, so the `kvm` group can't grant it. If you rely on Ubuntu's restriction or on the `kvm` group, don't install it: VM threads then can't run on that host.

Whatever prints a script decides what root runs. If your user can change the install that prints it (a checkout, or an install in your home folder), anything running as your user could change the script too. Read the script before you run it, or print it from an install only root can change, such as the packaged desktop app or a system-wide `f10`.

## Start a VM thread

In F10 Code, agents run only in VMs: **VM threads only** is on, so a new thread in a Git project starts in **New worktree**, which makes it a VM thread, and **Current checkout** can't be chosen. When the server, project, or provider can't run a VM, sending fails and says why; fix it, or turn off **VM threads only** to run agents on the host.

To pick it by hand:

1. Start a new thread in a Git project and open the composer's workspace picker.
2. Choose **New VM**. The base branch and **Start from remote** work as for **New worktree**, so a local branch with unpushed commits works too. If **New VM** is disabled, it says why.

   Or choose **VM on current checkout**: the VM works on the branch your project folder has checked out instead of a new one, and its pushes update the folder (see [Git and pushes](#git-and-pushes)). The folder needs a branch checked out, not a detached commit.

3. Send your first message. T3 Code creates the thread's branch in your project's repository (without a worktree folder), starts the VM, and checks out the branch in `/workspace`. A project's first VM thread takes longer to start, because T3 Code first makes the read-only copy of the repository that the project's VM threads share.

A thread is a VM thread from creation to deletion; it can't move into or out of a VM. You can switch to models of any Claude instance that can run VM threads; others are disabled in the model picker. Sending to several models at once can't start a VM thread.

Other ways to start one:

- **VM threads only** (**Settings → VM threads**, on by default): no agent on this server runs outside a VM, whoever starts it. New worktrees start as VM threads, and the server refuses any other launch: the project folder, a host worktree, a project that isn't a Git repository, or a provider that can't run in a VM. Threads that already run on the host stay readable, but their composer is locked and their agent takes no new turns; continue in a new thread. With the setting off, **Worktree means VM** decides.
- **Worktree means VM** (**Settings → VM threads**, on by default): every new worktree on this server starts as a VM thread when asked for by an app without VM threads (upstream T3 Code's web, desktop, or mobile app), an agent, a workflow, a scheduled task, or `t3 thread start --worktree`. This app's own composer offers **New VM**, so its **New worktree** stays on the host. When the server, project, or provider can't run a VM, the launch fails instead of making a worktree on the host.
- **Scheduled tasks**: in **Settings → Scheduled tasks**, set a task's workspace to **Create a new VM** or **Use the project checkout in a VM**, and each run starts a VM thread.
- **Agents**: `delegate_task` with `isolation: "vm"`, `t3_thread_launch` with a worktree workspace and `isolation: "vm"`, or `schedule_task` with `isolation: "vm"`. Agents can start VM threads only on their own server, not on a linked machine. An agent in a VM thread can't delegate.

## While a VM thread runs

- The thread header shows the VM's state: **VM · Running**, **Starting**, **Stopping**, **Stopped**, **Hibernated** (saved, see below), **Not created** (before the thread's first turn or terminal), or **Deleted** (after **Delete VM**). **Failed to start** and **Stopped unexpectedly** show the reason on hover; the next turn or terminal tries again.
- The VM starts with the first turn or terminal. It hibernates once nothing has used it for the **Idle timeout** (2 minutes by default): no turn, open terminal, running command, or connection a process in the VM holds open to the internet or to T3 Code. Background work the agent waits on keeps the VM running. Claude hibernates with the VM and picks up where it left off on the next turn. A stopped VM keeps its disk and starts again on the next turn.
- Hibernating writes the memory the VM has used to disk (up to its **Memory** setting) and stops it, and the next turn or terminal resumes it in well under a second, with whatever the agent left running, such as a database or a dev server. Its clock catches up with the host's within a second of resuming. A saved VM shows **VM · Hibernated** and stays saved across a T3 Code server restart, for up to 7 days (less when disk space runs short). A VM starts fresh instead after **Stop VM**, **Delete VM**, or archiving the thread, after an update that changes the VM image or a change to its vCPUs or Memory, or when it can't be resumed or there isn't room on disk to save it.
- **Stop** interrupts the agent in the VM. **Force stop** stops the whole VM with everything the agent started in it; the disk stays.
- Stopping the T3 Code server saves its running VMs the same way, even ones with an open terminal or a running turn, which end with the server. A VM that takes too long to save is stopped and starts fresh. A turn the restart interrupted [continues](./updating.md#continue-threads-after-restarts) as in other threads.
- Images and PDFs you attach reach Claude as usual. Other files are copied into the VM under `/home/agent/.t3/attachments`, and the agent gets that path.

## Terminal

A VM thread's [terminals](./terminal.md) open `bash` inside its VM, as the user `agent` in `/workspace`, and start the VM if needed. Project actions run there too. Use it to inspect the agent's work or to test the isolation yourself. An open terminal keeps the VM running.

A terminal's shell uses T3 Code's proxy like the agent's commands do, so allowed hosts answer there too. Outside a turn, a blocked request shows only its error in the terminal: `Blocked by T3 Code's VM network policy: …`.

## Your Claude config

With **Settings → VM threads → Your Claude config in VMs** on (the default), a VM thread's Claude gets your `CLAUDE.md`, your skills, and the plugins you installed for your user and turned on, from the Claude folder of the thread's Claude instance (`~/.claude`, or the instance's own folder). They're read-only in the VM: the agent can't change them, and nothing it changes reaches your machine. Settings, logins, history and the rest of the folder never go in. Plugins can bring hooks and MCP servers of their own; those run inside the VM, under its network policy.

T3 Code copies these files when a VM starts, so a change shows up the next time a VM starts, and a saved VM then starts fresh. A link that leads out of the skill or plugin it's in, a link at `CLAUDE.md`, `skills` or `plugins`, files T3 Code can't read, `.git` folders, and skills or plugins past 256 MB or 20,000 files in total are left out, and the server log says which. A VM's terminals see your `CLAUDE.md` and skills; to load a plugin there too, run `claude --plugin-dir /opt/claude-user/plugins/<plugin>`.

The agent can read these files and, like anything else it reads, send them to the hosts the VM can reach. Turn the setting off if they hold anything you wouldn't hand an untrusted agent; VMs then start without them.

## MCP servers

VM threads get none of your [MCP servers](./tools.md) until you allow one in **Settings → VM threads → MCP servers in VMs**. Only servers that run a command can be allowed; servers you reach at an address can't be used in VM threads.

An allowed server runs on your machine, not in the VM, with the command and secrets you configured, in an empty folder rather than your project. From your own environment it gets only `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM` and `USER`; anything else it needs goes in its environment variables in **Settings → Tools**. Each VM thread that uses it gets its own copy of the server, which stops, with anything it started, when the thread's VM stops or is saved. The VM never sees the server's command or secrets, only its tools. If it stops by itself, T3 Code's log has the end of what it printed.

Changing an allowed server's command or arguments turns it off for VM threads again, so allow it once more if you still want it there.

Each allowed server is a way out of the VM: the agent can call any of its tools, with your credentials, whatever you ask it to do. Allow only servers whose every tool you'd hand an untrusted agent. A thread's agent picks up a newly allowed server on its next turn; turning one off cuts it off at once.

## Network allowlist

Each project has its own list in **Settings → Projects → (project) → VM threads → Network allowlist**:

- Add a host name such as `registry.npmjs.org`, or `*.example.com` for every name below `example.com` (not `example.com` itself). IP addresses and ports can't be added; the list holds up to 200 hosts.
- Allowed hosts are reachable over HTTPS on port 443 only, through a tunnel T3 Code doesn't decrypt unless the host has a [credential](#network-credentials). Plain HTTP stays blocked. An allowed name that resolves to a local, private, or Tailscale address is blocked too.
- Changes apply to the next request; running VMs don't restart.
- The list is stored in the server's settings, never in `t3.json`, because the agent can edit and push the repository's files. Changing it needs provider management permission.

Only tools that send their requests through T3 Code's proxy reach the network. The agent and VM terminals get `HTTP_PROXY` and `HTTPS_PROXY` (in upper and lower case) and `NODE_USE_ENV_PROXY`, which Git, `curl`, `wget`, npm, pip and Node's built-in `fetch` follow. These fail inside a VM even for allowed hosts: `git@` (SSH) remotes, databases and other raw TCP, UDP, and tools that ignore the proxy settings or look up host names themselves. A failure that never reaches the proxy shows no blocked notice; the agent only sees a connection or DNS error.

A VM can hold 512 connections through the proxy at once. Past that, new ones get `503` until some close.

### Network credentials

For a private package index or registry, add a credential in **Settings → Projects → (project) → VM threads → Network credentials**. T3 Code adds it to every request the VM sends to that host, outside the VM, so the agent never holds it. Point the tool at the host without a password (for pip, `--index-url https://pypi.example.com/simple`).

- **PyPI token** sends the token as the password for the user name `__token__`, as PyPI, `twine` and most Python indexes expect.
- **Bearer token** sends `Authorization: Bearer <token>` (GitHub, npm registries, many APIs).
- **User name and password** sends HTTP basic auth (Artifactory, Nexus, GitLab deploy tokens).
- **Custom header** sends a header you name, such as GitLab's `PRIVATE-TOKEN` or an `X-API-Key`.

The host must also be on the allowlist. `*.example.com` covers the names below `example.com`; a credential for an exact name wins over one for a wildcard. A credential replaces any `Authorization` (or header of the same name) the VM sends.

To add the credential, T3 Code decrypts that host's HTTPS: it ends the VM's TLS connection with a certificate from its own certificate authority, which every VM trusts, and makes a new verified connection to the host. VM threads trust that authority through the system certificate store, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE` and `NODE_EXTRA_CA_CERTS`; a tool with its own fixed list of certificates fails for these hosts only. Hosts without a credential stay tunnels T3 Code doesn't decrypt.

A host that echoes request headers back (some debugging endpoints do) shows the credential to the VM, so add credentials only for hosts you trust with them.

When a turn's request is blocked, the turn shows **Network request blocked** with the host, once per host per turn. **Allow host** opens the project's allowlist with that host filled in; nothing changes until you choose **Add**. A notice for a `*.t3.internal` host has no **Allow host**: the agent asked T3 Code's Claude, Git, or tools route for something VM threads can't use.

## Git and pushes

- In the VM, `origin` is your project's repository on the host, served by T3 Code (`http://git.t3.internal/project.git`).
- `git push` from the VM can only fast-forward the thread's own branch. Pushes to other branches or tags, force-pushes, and deletions are refused with a `T3 Code refused …` message, and pushed objects are checked before they're stored. Your repository's own hooks don't run for these pushes.
- An accepted push updates the branch in your project's repository at once, so you can review it on your machine. T3 Code then pushes the branch to your `origin` remote with your Git credentials and tells the VM whether that push worked, without Git's own output, which names your remote and folders. If that upstream push fails, or the repository has no `origin`, the branch is still updated in your repository.
- While the thread's branch is checked out in your project folder, as it is for **VM on current checkout**, a push also updates the folder's files, but only when the folder has no uncommitted changes; otherwise the push is refused and nothing changes. It's also refused when the repository's Git config sets up checkout filters, such as Git LFS, which T3 Code won't run for a VM's commits.
- While the thread's branch is checked out in one of the project's other worktrees, pushes to it from the VM are refused. To review the branch there, check out its commit instead (`git switch --detach <branch>`).
- Commits made in the VM use the global Git name and email of the server's user.
- The Git panel, **Commit & push**, and **Create PR** are hidden for VM threads: the agent pushes from its VM.

## Browse and search a VM's files

The files panel, the file picker, content search, and `@` file mentions show the VM's `/workspace`, not your project folder, and opening a file from a VM thread's diff shows it there too. Opening them wakes a hibernated VM. A stopped VM isn't started just to show its files: its next turn or terminal starts it. A VM thread has nothing to show before its first turn or terminal creates its VM, or after **Delete VM**, and a new thread set to run in a VM shows no files until then. Files the agent just made can take a few seconds to show up in the file picker.

Files open read-only and as text: to change one, ask the agent. Images, PDFs and other binary files don't preview, and files past 1 MB show their first 1 MB. A folder shows at most 5,000 entries, and links that lead out of `/workspace` don't open.

## Stop or delete a VM

To end everything running in a VM but keep its disk, choose **Stop VM…** from the thread's menu (click the thread title), the sidebar's right-click menu, or the command palette. On a hibernated VM this discards what it saved, so the next turn or terminal starts it fresh instead of resuming it. You can't stop a VM while the agent works in it; stop the turn first.

Archiving a VM thread stops its VM the same way, ending a turn that's still running, and keeps its disk. After you unarchive the thread, the next turn or terminal starts the VM fresh, with the agent's files as it left them.

**Delete VM…**, in the same menus, removes the VM and its disk, so uncommitted or unpushed work in the VM is lost. The conversation stays: the next message or terminal creates a fresh VM from the thread's branch in your repository, and Claude continues the same conversation. Earlier turns' diffs go with the disk, and rewinding to an earlier message then keeps only the conversation, not the files. You can't delete a VM while the agent works in it; stop the turn first. An open terminal on the VM closes.

Deleting the thread deletes its VM as well.

## Not available in VM threads

These features act on files or processes on the host, so web and desktop mark them as not available in VM threads, or hide them:

- Forks and side chats.
- Opening the agent's file links in chat, and opening a VM's files in an editor, downloading them, or previewing them in the browser.
- Built-in browser previews and devices.
- Git status, branch switching, **Commit & push**, **Create PR**, and opening the thread in an editor.
- **Move to project…** and **Continue on another machine…**.

VM threads also don't run the project's worktree setup or settle scripts (project actions still run, in the VM's terminal; toolchains come from the [project setup](#project-setup)), and their agent can't delegate tasks, use T3 Code tools other than the three above, or use MCP servers you haven't [allowed](#mcp-servers). Its composer offers nothing that points at the host: `@` lists no projects, threads, or machines, folders can't be added, and a thread you drop on the composer comes in as a copy of its conversation.

The mobile app has no VM controls yet. Turn on **VM threads only** or **Worktree means VM** to start VM threads from it; with **VM threads only**, a message it sends to a host thread fails with the reason. It shows VM threads without the VM badge, and its Git and file views for them show your project folder on the host, not the VM. Its terminals open in the VM. Editing a VM scheduled task there keeps it a VM task.

## Settings

**Settings → VM threads** applies to one environment or all of them, and changing it needs provider management permission:

- **Require isolation**: VMs never run contained. It turns on by itself the first time the server sees VMs can run isolated; while it's on and they can't, starting a VM fails and **Availability** shows the fix. Turning it off asks for confirmation. Either way, a VM that ran isolated never runs contained.
- **VM threads only** and **Worktree means VM**: see [Start a VM thread](#start-a-vm-thread).
- **Your Claude config in VMs** (on by default): see [Your Claude config](#your-claude-config).
- **MCP servers in VMs** (all off by default): see [MCP servers](#mcp-servers).
- **vCPUs** (default 4) and **Memory** (default 4096 MiB): per VM, from its next start (a saved VM then starts fresh).
- **Disk size** (default 20 GiB): for new VM disks. A disk takes up only the space the VM has written, and existing VMs keep their size until you delete them.
- **Idle timeout** (default 2 minutes).

Each VM's disk is in `vm/threads` in the T3 home folder, or `vm/slots` when it runs isolated, and **Delete VM** frees it; archiving the thread keeps it. A disk doesn't shrink when the VM deletes files, only when you delete the VM. Keep the `vm` folder on one file system: don't move `vm/threads`, `vm/slots` or `vm/images` to another disk with a link.

When a VM fails to start or stops unexpectedly, its folder holds `serial.log` (the VM's console) and `firecracker.log`, and `journalctl --user -u 'f10-vm-*'` shows what systemd saw.

A project's VM threads share a read-only copy of its repository in `vm/layers`, with what its [setup](#project-setup) installed, so a VM's disk holds only the files the agent changes and those that differ on its branch. Once a copy is a week old, new VM threads get a fresh one. A copy is removed when no VM uses it any more. T3 Code also keeps a copy of each VM thread's Claude history in `vm/mirrors`, so the conversation survives **Delete VM**; it's removed with the thread.
