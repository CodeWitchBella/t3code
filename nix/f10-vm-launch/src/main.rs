//! f10-vm-launch: starts one of F10 Code's Firecracker VMs without root.
//!
//!   f10-vm-launch probe
//!       One line of JSON on stdout: {"landlockAbi", "userns", "newuidmap", "subuid", "subgid",
//!       "kvm", "containedSandbox", "version"}. `userns`: this launcher can make a user namespace
//!       and hold capabilities there. `newuidmap`: shadow-utils' helpers are installed, root's and
//!       privileged. `subuid`/`subgid`: the caller's range, {"start","count"}, or null. `kvm`:
//!       a uid with no groups can open /dev/kvm read-write. `containedSandbox`: `contained` can
//!       run: systemd can sandbox a user unit (unprivileged user namespaces aren't restricted, as
//!       AppArmor does), and Landlock is at ABI 9.
//!
//!   f10-vm-launch isolated --slot N --slot-dir DIR --firecracker FILE --bwrap FILE [--writable-setup]
//!       Maps a new user namespace's uid and gid 0 to the caller and 1 to the caller's subordinate
//!       id `start + count - 1 - N` (N below count / 2), through /usr/bin/newuidmap and
//!       /usr/bin/newgidmap. As its root, binds DIR and this launcher where uid 1 can reach them
//!       without the caller's home, drops to uid 1 with no groups or capabilities, a session
//!       keyring of its own and no_new_privs, and execs bwrap, which jails `/f10-vm-launch confine`
//!       with only /dev/kvm and DIR (as /work). That confines itself with Landlock and a system
//!       call allowlist (seccomp.rs) and execs Firecracker.
//!
//!   f10-vm-launch contained --slot-dir DIR --firecracker FILE [--writable-setup]
//!       As the caller, with no namespace of its own: confines itself with Landlock on DIR and the
//!       system call allowlist, and execs Firecracker in it. Only inside a systemd user unit whose
//!       sandbox applied (its `/` is read-only, as `ProtectSystem=strict` makes it), on a host that
//!       lets systemd apply one, with Landlock ABI 9: below it, Landlock can't keep Firecracker
//!       from connecting to the user's sockets (the user bus, docker.sock), nor, below 6, from
//!       signalling the user's processes.
//!
//!   f10-vm-launch confine [--writable-setup]
//!       Internal, the last step of `isolated` inside the jail: Firecracker is descriptor 3.
//!
//! Firecracker runs with `--api-sock work/run/api.sock --log-path work/firecracker.log`
//! and an empty environment;
//! stdout and stderr are its own. `--writable-setup` lets a setup build write `setup.img`.
//!
//! The launcher may be root's with an AppArmor profile granting it user namespaces (Ubuntu), so
//! argv is anyone's: it runs no program, mount or argument a caller chooses, only the bwrap and
//! Firecracker whose sha256s it was built with, and only the caller's own subordinate ids. The
//! sha256 check is no boundary against the caller, who can rewrite their own files between it and
//! the exec: it keeps the launcher from running other programs under its AppArmor profile beyond
//! what ptrace of it (the caller's own process) allows anyway. DIR
//! must be an existing folder the caller owns, reached through no symlink. Before Firecracker
//! starts, every non-folder in DIR/run is removed (Landlock leaves it no way to remove a stale
//! socket) and DIR/hibernation is made if missing, so snapshots have a folder to be granted.
//!
//! Exit codes before Firecracker runs; after, they are Firecracker's (or bwrap's, 1):
//!   64  bad arguments
//!   65  no /etc/subuid or /etc/subgid line for the caller, or the slot is outside its lower half
//!   66  DIR is not an existing folder the caller owns, reached through no symlink
//!   67  bwrap or Firecracker is not the pinned build (or this launcher was built without pins)
//!   68  Landlock is unavailable or did not apply
//!   69  the user namespace, its id maps or its capabilities could not be had (newuidmap or
//!       newgidmap missing or refusing, or AppArmor restricting user namespaces)
//!   70  `contained` outside a sandboxed user unit, on a host where systemd can't sandbox one, or
//!       below Landlock ABI 9
//!   71  any other system call failed
//!   72  the launcher is setuid or setgid, which it never is meant to be

mod args;
mod confine;
mod ids;
mod probe;
mod seccomp;
mod sha256;
mod sys;

use std::ffi::{CStr, OsStr};
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;

use args::{Command, Contained, Isolated};
use ids::Range;

pub const NEWUIDMAP: &CStr = c"/usr/bin/newuidmap";
pub const NEWGIDMAP: &CStr = c"/usr/bin/newgidmap";

const FIRECRACKER_SHA256: Option<&str> = option_env!("F10_FIRECRACKER_SHA256");
const BWRAP_SHA256: Option<&str> = option_env!("F10_BWRAP_SHA256");

const EXIT_USAGE: i32 = 64;
const EXIT_IDS: i32 = 65;
const EXIT_SLOT_DIR: i32 = 66;
const EXIT_PIN: i32 = 67;
const EXIT_LANDLOCK: i32 = 68;
const EXIT_USERNS: i32 = 69;
const EXIT_UNSANDBOXED: i32 = 70;
const EXIT_SYSTEM: i32 = 71;
const EXIT_SETID: i32 = 72;

/// `contained` runs as the user: only Landlock's `RESOLVE_UNIX` (ABI 9) and signal scope (ABI 6)
/// keep Firecracker from the user's sockets and processes.
pub const CONTAINED_LANDLOCK_ABI: i32 = 9;

/// Where `isolated` stages the jail's sources, on a tmpfs in its own mount namespace.
const STAGED_WORK: &CStr = c"/tmp/work";
const STAGED_SELF: &CStr = c"/tmp/f10-vm-launch";
/// Firecracker's descriptor through bwrap into `confine`.
const FIRECRACKER_FD: i32 = 3;

const FIRECRACKER_ARGV: [&CStr; 5] = [
    c"firecracker",
    c"--api-sock",
    c"work/run/api.sock",
    c"--log-path",
    c"work/firecracker.log",
];

const BWRAP_ARGV: [&CStr; 27] = [
    c"bwrap",
    c"--unshare-all",
    c"--unshare-user",
    c"--disable-userns",
    c"--die-with-parent",
    c"--new-session",
    c"--cap-drop",
    c"ALL",
    c"--tmpfs",
    c"/",
    c"--dir",
    c"/dev",
    c"--dev-bind",
    c"/dev/kvm",
    c"/dev/kvm",
    c"--ro-bind",
    STAGED_SELF,
    c"/f10-vm-launch",
    c"--bind",
    STAGED_WORK,
    c"/work",
    c"--remount-ro",
    c"/",
    c"--chdir",
    c"/",
    c"--",
    c"/f10-vm-launch",
];

struct Failure {
    code: i32,
    message: String,
}

fn failure(code: i32, message: impl Into<String>) -> Failure {
    Failure {
        code,
        message: message.into(),
    }
}

/// Maps an error to a failure with `code`, prefixed with `context`.
fn or_fail<E: std::fmt::Display>(code: i32, context: &str) -> impl FnOnce(E) -> Failure + '_ {
    move |error| failure(code, format!("{context}: {error}"))
}

/// The caller's `/etc/subuid` and `/etc/subgid` ranges.
pub fn caller_ranges() -> (Option<Range>, Option<Range>) {
    let uid = unsafe { libc::getuid() };
    let passwd = std::fs::read_to_string("/etc/passwd").unwrap_or_default();
    let name = ids::passwd_name(&passwd, uid);
    let range = |path: &str| {
        let content = std::fs::read_to_string(path).ok()?;
        ids::subordinate_range(&content, name, uid)
    };
    (range("/etc/subuid"), range("/etc/subgid"))
}

/// A folder the caller owns, reached through no symlink.
fn open_slot_dir(path: &OsStr) -> Result<(OwnedFd, libc::stat), Failure> {
    let shown = path.to_string_lossy();
    let fd = sys::open_directory_no_symlinks(path).map_err(|error| {
        let reason = match error.raw_os_error() {
            Some(libc::ENOTDIR) => "is or goes through a symlink or a file".into(),
            _ => error.to_string(),
        };
        failure(EXIT_SLOT_DIR, format!("--slot-dir {shown}: {reason}"))
    })?;
    let stat = sys::fstat(fd.as_fd()).map_err(or_fail(EXIT_SLOT_DIR, &shown))?;
    if stat.st_uid != unsafe { libc::getuid() } {
        return Err(failure(
            EXIT_SLOT_DIR,
            format!("--slot-dir {shown} is not yours"),
        ));
    }
    Ok((fd, stat))
}

/// Opens a binary and checks it is the build this launcher pins.
fn open_pinned(path: &OsStr, pinned: Option<&str>, what: &str) -> Result<OwnedFd, Failure> {
    let pinned =
        pinned.ok_or_else(|| failure(EXIT_PIN, format!("built without a pinned {what}")))?;
    let shown = path.to_string_lossy();
    let name = sys::cstring(path.as_bytes()).map_err(or_fail(EXIT_PIN, &shown))?;
    let fd = sys::openat(None, &name, libc::O_RDONLY).map_err(or_fail(EXIT_PIN, &shown))?;
    let stat = sys::fstat(fd.as_fd()).map_err(or_fail(EXIT_PIN, &shown))?;
    if !sys::is_type(&stat, libc::S_IFREG) {
        return Err(failure(EXIT_PIN, format!("{shown} is not a file")));
    }
    let actual = sys::sha256(fd.as_fd()).map_err(or_fail(EXIT_PIN, &shown))?;
    if actual != pinned {
        return Err(failure(
            EXIT_PIN,
            format!("{shown} has sha256 {actual}, not the pinned {what}'s {pinned}"),
        ));
    }
    Ok(fd)
}

/// Removes what's in `run/` but folders, and makes `hibernation/`, as the caller.
fn prepare_slot(slot: BorrowedFd) -> Result<(), Failure> {
    match sys::openat(
        Some(slot),
        c"run",
        libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW,
    ) {
        Ok(run) => {
            sys::remove_non_directories(run.as_fd()).map_err(or_fail(EXIT_SYSTEM, "run/"))?
        }
        Err(error) if error.raw_os_error() == Some(libc::ENOENT) => {}
        Err(error) => return Err(or_fail(EXIT_SYSTEM, "run/")(error)),
    }
    sys::ensure_directory(slot, c"hibernation", 0o700).map_err(or_fail(EXIT_SYSTEM, "hibernation/"))
}

fn same_file(a: &libc::stat, b: &libc::stat) -> bool {
    a.st_dev == b.st_dev && a.st_ino == b.st_ino
}

/// Unshares a user and mount namespace, and has the host's newuidmap and newgidmap, run by a
/// child still in the host's namespaces, map 0 to the caller and 1 to the VM's ids.
fn enter_namespace(caller: (u32, u32), vm: (u32, u32)) -> Result<(), Failure> {
    let mut pipe = [0; 2];
    sys::result(unsafe { libc::pipe2(pipe.as_mut_ptr(), libc::O_CLOEXEC) })
        .map_err(or_fail(EXIT_SYSTEM, "pipe"))?;
    let [reader, writer] = pipe;
    let parent = unsafe { libc::getpid() };
    let child = unsafe { libc::fork() };
    if child == 0 {
        unsafe { libc::close(writer) };
        let mut byte = 0u8;
        let ready = unsafe { libc::read(reader, (&mut byte as *mut u8).cast(), 1) } == 1;
        let map = |helper: &CStr, own: u32, vm: u32| {
            std::process::Command::new(OsStr::from_bytes(helper.to_bytes()))
                .args([
                    parent.to_string(),
                    "0".into(),
                    own.to_string(),
                    "1".into(),
                    "1".into(),
                ])
                .args([vm.to_string(), "1".into()])
                .env_clear()
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
        };
        let mapped = ready && map(NEWUIDMAP, caller.0, vm.0) && map(NEWGIDMAP, caller.1, vm.1);
        unsafe { libc::_exit(if mapped { 0 } else { 1 }) };
    }
    unsafe { libc::close(reader) };
    if child < 0 {
        return Err(or_fail(EXIT_SYSTEM, "fork")(std::io::Error::last_os_error()));
    }
    let unshared = sys::result(unsafe { libc::unshare(libc::CLONE_NEWUSER | libc::CLONE_NEWNS) });
    if unshared.is_ok() {
        unsafe { libc::write(writer, b"1".as_ptr().cast(), 1) };
    }
    unsafe { libc::close(writer) };
    let mut status = 0;
    unsafe { libc::waitpid(child, &mut status, 0) };
    unshared.map_err(or_fail(EXIT_USERNS, "user namespace"))?;
    if !(libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 0) {
        return Err(failure(
            EXIT_USERNS,
            "newuidmap or newgidmap did not map the VM's ids",
        ));
    }
    Ok(())
}

fn isolated(args: Isolated) -> Result<(), Failure> {
    let caller = unsafe { (libc::getuid(), libc::getgid()) };
    let (subuid, subgid) = caller_ranges();
    let vm_id = |range: Option<Range>, file: &str| {
        let range =
            range.ok_or_else(|| failure(EXIT_IDS, format!("{file} has no line for you")))?;
        ids::host_id(range, args.slot).ok_or_else(|| {
            failure(
                EXIT_IDS,
                format!(
                    "slot {} is outside the lower half of your {file} range",
                    args.slot
                ),
            )
        })
    };
    let vm = (vm_id(subuid, "/etc/subuid")?, vm_id(subgid, "/etc/subgid")?);
    if vm.0 == caller.0 || vm.1 == caller.1 {
        return Err(failure(
            EXIT_IDS,
            "your subordinate range holds your own id",
        ));
    }
    let (slot_dir, slot_stat) = open_slot_dir(&args.slot_dir)?;
    let firecracker = open_pinned(&args.firecracker, FIRECRACKER_SHA256, "Firecracker")?;
    let bwrap = open_pinned(&args.bwrap, BWRAP_SHA256, "bwrap")?;
    if sys::landlock_abi() < 1 {
        return Err(failure(
            EXIT_LANDLOCK,
            "Landlock is unavailable or disabled",
        ));
    }
    for helper in [NEWUIDMAP, NEWGIDMAP] {
        if unsafe { libc::access(helper.as_ptr(), libc::X_OK) } != 0 {
            return Err(failure(
                EXIT_USERNS,
                format!("{} is missing", helper.to_string_lossy()),
            ));
        }
    }
    prepare_slot(slot_dir.as_fd())?;
    let exe_path =
        sys::readlink(c"/proc/self/exe").map_err(or_fail(EXIT_SYSTEM, "/proc/self/exe"))?;
    let exe_stat = sys::openat(None, c"/proc/self/exe", libc::O_PATH)
        .and_then(|fd| sys::fstat(fd.as_fd()))
        .map_err(or_fail(EXIT_SYSTEM, "/proc/self/exe"))?;
    drop(slot_dir);

    enter_namespace(caller, vm)?;

    // Root of the new namespace, still the caller on the host: what it opens now resolves in
    // its own mount namespace, the only one it can bind from.
    let system = |context: &'static str| or_fail(EXIT_SYSTEM, context);
    // The first use of its capabilities, which AppArmor's userns restriction denies.
    sys::mount(None, c"/", None, libc::MS_REC | libc::MS_PRIVATE, None).map_err(or_fail(
        EXIT_USERNS,
        "the user namespace holds no capabilities (is this launcher's AppArmor profile loaded?)",
    ))?;
    let (slot_dir, again) = open_slot_dir(&args.slot_dir)?;
    let exe_name = sys::cstring(&exe_path).map_err(system("/proc/self/exe"))?;
    let exe = sys::openat(None, &exe_name, libc::O_PATH).map_err(system("/proc/self/exe"))?;
    let exe_again = sys::fstat(exe.as_fd()).map_err(system("/proc/self/exe"))?;
    if !same_file(&slot_stat, &again) || !same_file(&exe_stat, &exe_again) {
        return Err(failure(
            EXIT_SLOT_DIR,
            "--slot-dir or the launcher changed while it started",
        ));
    }
    let tmpfs_flags = libc::MS_NOSUID | libc::MS_NODEV | libc::MS_NOEXEC;
    sys::mount(
        Some(c"tmpfs"),
        c"/tmp",
        Some(c"tmpfs"),
        tmpfs_flags,
        Some(c"mode=0755,size=64k"),
    )
    .map_err(system("tmpfs"))?;
    sys::result(unsafe { libc::mkdir(STAGED_WORK.as_ptr(), 0o755) }).map_err(system("mkdir"))?;
    drop(
        sys::openat(
            None,
            STAGED_SELF,
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL,
        )
        .map_err(system("mknod"))?,
    );
    for (source, target) in [
        (slot_dir.as_raw_fd(), STAGED_WORK),
        (exe.as_raw_fd(), STAGED_SELF),
    ] {
        let source =
            sys::cstring(format!("/proc/self/fd/{source}").as_bytes()).map_err(system("bind"))?;
        sys::mount(Some(&source), target, None, libc::MS_BIND, None).map_err(system("bind"))?;
    }
    drop((slot_dir, exe));

    let bwrap =
        unsafe { libc::fcntl(bwrap.as_raw_fd(), libc::F_DUPFD_CLOEXEC, FIRECRACKER_FD + 1) };
    sys::result(bwrap).map_err(system("dup"))?;
    sys::dup2(firecracker.as_raw_fd(), FIRECRACKER_FD).map_err(system("dup"))?;
    sys::set_cloexec(FIRECRACKER_FD, false).map_err(system("dup"))?;
    sys::close_from(FIRECRACKER_FD as u32 + 1, true).map_err(system("close_range"))?;

    // Uid 1 from here on: no groups, no capabilities, none to regain.
    sys::clear_bounding_set().map_err(system("bounding set"))?;
    sys::result(unsafe { libc::setgroups(0, std::ptr::null()) }).map_err(system("setgroups"))?;
    sys::result(unsafe { libc::setresgid(1, 1, 1) }).map_err(system("setresgid"))?;
    sys::result(unsafe { libc::setresuid(1, 1, 1) }).map_err(system("setresuid"))?;
    // The unit's session keyring stays possessed across setresuid; the VM's uid gets an empty one.
    sys::join_new_session_keyring().map_err(system("session keyring"))?;
    sys::clear_capabilities().map_err(system("capset"))?;
    sys::prctl(libc::PR_SET_NO_NEW_PRIVS, 1).map_err(system("no_new_privs"))?;
    sys::result(unsafe { libc::chdir(c"/".as_ptr()) }).map_err(system("chdir"))?;

    let mut argv = BWRAP_ARGV.to_vec();
    argv.push(c"confine");
    if args.writable_setup {
        argv.push(c"--writable-setup");
    }
    let error = sys::execveat(unsafe { BorrowedFd::borrow_raw(bwrap) }, &argv);
    Err(or_fail(EXIT_SYSTEM, "bwrap")(error))
}

/// Whether the unit's mount sandbox is in effect, seen as the read-only `/` that
/// `ProtectSystem=strict` (always in the runtime's sandbox) makes. Where systemd dropped the
/// sandbox, `/` is as writable as the host's.
fn unit_sandbox_applied() -> bool {
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    let result = unsafe { libc::statvfs(c"/".as_ptr(), &mut stat) };
    result == 0 && stat.f_flag & libc::ST_RDONLY != 0
}

fn contained(args: Contained) -> Result<(), Failure> {
    let abi = sys::landlock_abi();
    if abi < CONTAINED_LANDLOCK_ABI {
        return Err(failure(
            EXIT_UNSANDBOXED,
            format!(
                "contained needs Landlock ABI {CONTAINED_LANDLOCK_ABI}, and this kernel has {abi}"
            ),
        ));
    }
    if !probe::unprivileged_userns_allowed() {
        return Err(failure(
            EXIT_UNSANDBOXED,
            "this host restricts unprivileged user namespaces, so systemd can't sandbox a user unit",
        ));
    }
    if !unit_sandbox_applied() {
        return Err(failure(
            EXIT_UNSANDBOXED,
            "not in a user unit whose sandbox applied (/ is writable)",
        ));
    }
    let (slot_dir, _) = open_slot_dir(&args.slot_dir)?;
    let firecracker = open_pinned(&args.firecracker, FIRECRACKER_SHA256, "Firecracker")?;
    prepare_slot(slot_dir.as_fd())?;
    // Firecracker's paths start with `work`, which here is the slot directory itself.
    sys::ensure_symlink(slot_dir.as_fd(), c"work", c".").map_err(or_fail(EXIT_SYSTEM, "work"))?;
    sys::result(unsafe { libc::fchdir(slot_dir.as_raw_fd()) })
        .map_err(or_fail(EXIT_SYSTEM, "chdir"))?;
    sys::close_from(3, true).map_err(or_fail(EXIT_SYSTEM, "close_range"))?;
    let abi = confine::restrict(slot_dir.as_fd(), firecracker.as_fd(), args.writable_setup)
        .map_err(|message| failure(EXIT_LANDLOCK, message))?;
    eprintln!("f10-vm-launch: contained, Landlock ABI {abi}");
    seccomp::install().map_err(or_fail(EXIT_SYSTEM, "seccomp"))?;
    let error = sys::execveat(firecracker.as_fd(), &FIRECRACKER_ARGV);
    Err(or_fail(EXIT_SYSTEM, "firecracker")(error))
}

fn confine(writable_setup: bool) -> Result<(), Failure> {
    let firecracker = unsafe { BorrowedFd::borrow_raw(FIRECRACKER_FD) };
    let stat = sys::fstat(firecracker).map_err(or_fail(EXIT_PIN, "descriptor 3"))?;
    let pinned = FIRECRACKER_SHA256
        .ok_or_else(|| failure(EXIT_PIN, "built without a pinned Firecracker"))?;
    if !sys::is_type(&stat, libc::S_IFREG)
        || sys::sha256(firecracker).map_err(or_fail(EXIT_PIN, "descriptor 3"))? != pinned
    {
        return Err(failure(
            EXIT_PIN,
            "descriptor 3 is not the pinned Firecracker",
        ));
    }
    let work = sys::openat(
        None,
        c"/work",
        libc::O_PATH | libc::O_DIRECTORY | libc::O_NOFOLLOW,
    )
    .map_err(or_fail(EXIT_SYSTEM, "/work"))?;
    sys::result(unsafe { libc::chdir(c"/".as_ptr()) }).map_err(or_fail(EXIT_SYSTEM, "chdir"))?;
    sys::set_cloexec(FIRECRACKER_FD, true).map_err(or_fail(EXIT_SYSTEM, "descriptor 3"))?;
    sys::close_from(FIRECRACKER_FD as u32 + 1, true)
        .map_err(or_fail(EXIT_SYSTEM, "close_range"))?;
    let abi = confine::restrict(work.as_fd(), firecracker, writable_setup)
        .map_err(|message| failure(EXIT_LANDLOCK, message))?;
    eprintln!("f10-vm-launch: isolated, Landlock ABI {abi}");
    seccomp::install().map_err(or_fail(EXIT_SYSTEM, "seccomp"))?;
    let error = sys::execveat(firecracker, &FIRECRACKER_ARGV);
    Err(or_fail(EXIT_SYSTEM, "firecracker")(error))
}

fn main() {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let outcome = (|| {
        let setid =
            unsafe { libc::geteuid() != libc::getuid() || libc::getegid() != libc::getgid() };
        if setid {
            return Err(failure(EXIT_SETID, "refusing to run setuid or setgid"));
        }
        let command = args::parse(&args).map_err(|message| failure(EXIT_USAGE, message))?;
        if !matches!(command, Command::Confine { .. }) {
            sys::close_from(3, false).map_err(or_fail(EXIT_SYSTEM, "close_range"))?;
        }
        match command {
            Command::Probe => std::process::exit(probe::run()),
            Command::Isolated(args) => isolated(args),
            Command::Contained(args) => contained(args),
            Command::Confine { writable_setup } => confine(writable_setup),
        }
    })();
    if let Err(Failure { code, message }) = outcome {
        eprintln!("f10-vm-launch: {message}");
        std::process::exit(code);
    }
}
