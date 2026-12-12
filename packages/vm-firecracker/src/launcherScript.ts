/**
 * The root step `isolated` VMs need on Ubuntu, printed as a POSIX sh script to pipe into `sudo sh`:
 * the pinned launcher, an AppArmor profile granting it `userns`, a udev rule opening /dev/kvm to
 * every uid, and newuidmap, newgidmap and setfacl. It saves its uninstall script beside the launcher.
 */
import { PINNED_FILES } from "./guestImage.ts";
import { SYSTEM_VM_DIRECTORY } from "./launcher.ts";

export const LAUNCHER_PATH = `${SYSTEM_VM_DIRECTORY}/f10-vm-launch`;
export const LAUNCHER_UNINSTALL_PATH = `${SYSTEM_VM_DIRECTORY}/uninstall-launcher`;
export const LAUNCHER_APPARMOR_PROFILE = "/etc/apparmor.d/f10-vm-launch";
export const KVM_UDEV_RULE = "/etc/udev/rules.d/65-f10-vm-kvm.rules";

// Unconfined but named, like Ubuntu's own profiles for browsers that sandbox with user namespaces.
export const renderLauncherProfile = () =>
  `# F10 Code's VM launcher may make user namespaces, which this host restricts to profiles allowing it.
abi <abi/4.0>,
include <tunables/global>

profile f10-vm-launch ${LAUNCHER_PATH} flags=(unconfined) {
  userns,
}
`;

// After Ubuntu's own kvm rule, which makes it 0660 root:kvm.
export const renderKvmRule = () =>
  `# F10 Code: /dev/kvm for every user, as Fedora has it, so each VM's own uid can open it.
KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"
`;

/** Quoted, so the shell expands nothing in `content`. */
const heredoc = (content: string) => `<<'F10_EOF'\n${content}F10_EOF`;

/**
 * Both scripts' fixed environment and checks. The braces make the shell read all of it before
 * running any of it: piped into `sudo sh`, a cut-off script runs nothing, and no command it runs
 * can read the rest as its own input.
 */
const preamble = (command: string) => `{
set -eu
PATH=/usr/bin:/usr/sbin
export PATH
umask 022
cd /

fail() {
  printf '${command}: %s\\n' "$1" >&2
  exit 1
}

[ "$(/usr/bin/id -u)" = 0 ] || fail "run this as root, with sudo sh."

# Writes standard input to $1, root's with mode $2, through a new file beside it renamed over it.
put() {
  pending="\${1%/*}/.\${1##*/}.f10-new"
  /usr/bin/rm -f -- "$pending"
  /usr/bin/cat >"$pending"
  /usr/bin/chown -- 0:0 "$pending"
  /usr/bin/chmod -- "$2" "$pending"
  /usr/bin/mv -f -T -- "$pending" "$1"
}

# udev applies the rules to /dev/kvm as they are now; its default permissions apply on "add" only.
reload_kvm() {
  /usr/bin/udevadm control --reload
  if [ -e /dev/kvm ]; then /usr/bin/udevadm trigger --action=add --sysname-match=kvm --settle; fi
}
`;

/**
 * Installs or updates the launcher setup. Idempotent: every file is replaced and the profile and
 * rule reloaded. `--from FILE` installs a local copy of the launcher instead of downloading it,
 * still checked against the pin.
 */
export const renderInstallLauncherScript = () => {
  const launcher = PINNED_FILES["f10-vm-launch"];
  return `#!/bin/sh
# F10 Code's rootless VM launcher for Ubuntu. Read it, then run it with sudo sh. It installs:
#   - ${LAUNCHER_PATH}: downloaded and checked against its pinned sha256
#   - ${LAUNCHER_APPARMOR_PROFILE}: lets that launcher make user namespaces, which Ubuntu
#     otherwise restricts. In effect this lifts the restriction for this host's users: a user's
#     process can ptrace a launcher that user started, or join a user namespace it made, and so
#     hold capabilities in a user namespace, as any process can on Fedora and most distributions
#   - ${KVM_UDEV_RULE}: /dev/kvm usable by every user, so each VM can run as its own uid
#   - the uidmap and acl packages, for newuidmap, newgidmap and setfacl, if they're missing
#   - ${LAUNCHER_UNINSTALL_PATH}, which removes it all again but the packages
# Running it again updates the setup. It runs nothing until it's all read.
${preamble("install-launcher")}
case "$#:\${1-}" in
  0:) from= ;;
  2:--from) from=$2 ;;
  *) fail "it takes no arguments, or --from FILE to install FILE rather than download it." ;;
esac
# The pinned launcher is x86_64's: elsewhere it would pass its check and never run.
[ "$(/usr/bin/uname -m)" = x86_64 ] || fail "VMs run on x86_64 only, and this host is $(/usr/bin/uname -m)."
[ -x /usr/sbin/apparmor_parser ] && [ -d /etc/apparmor.d ] || fail "this is for hosts with AppArmor, as Ubuntu has."

# --- Packages ------------------------------------------------------------------------------------
if [ ! -x /usr/bin/newuidmap ] || [ ! -x /usr/bin/newgidmap ] || [ ! -x /usr/bin/setfacl ]; then
  DEBIAN_FRONTEND=noninteractive /usr/bin/apt-get update
  DEBIAN_FRONTEND=noninteractive /usr/bin/apt-get install -y --no-install-recommends uidmap acl
fi

# --- The launcher, checked against its pin -------------------------------------------------------
work=$(/usr/bin/mktemp -d /tmp/f10-vm-launch.XXXXXXXXXX)
trap '/usr/bin/rm -rf -- "$work"' EXIT
trap 'exit 1' HUP INT TERM
if [ -n "$from" ]; then
  /usr/bin/cp -- "$from" "$work/f10-vm-launch"
else
  [ -x /usr/bin/curl ] || fail "/usr/bin/curl is missing: install curl, then run this again."
  echo "Downloading ${launcher.url}"
  /usr/bin/curl --proto =https --proto-redir =https --fail --silent --show-error --location \\
    --output "$work/f10-vm-launch" ${launcher.url}
fi
/usr/bin/sha256sum --check --quiet --strict <<EOF
${launcher.sha256}  $work/f10-vm-launch
EOF
if [ -L ${SYSTEM_VM_DIRECTORY} ] || { [ -e ${SYSTEM_VM_DIRECTORY} ] && [ ! -d ${SYSTEM_VM_DIRECTORY} ]; }; then
  fail "${SYSTEM_VM_DIRECTORY} is not a folder: move it away, then run this again."
fi
/usr/bin/install -d -o 0 -g 0 -m 0755 -- ${SYSTEM_VM_DIRECTORY}
/usr/bin/install -o 0 -g 0 -m 0755 -- "$work/f10-vm-launch" ${SYSTEM_VM_DIRECTORY}/.f10-vm-launch.f10-new
/usr/bin/mv -f -T -- ${SYSTEM_VM_DIRECTORY}/.f10-vm-launch.f10-new ${LAUNCHER_PATH}
put ${LAUNCHER_UNINSTALL_PATH} 0644 ${heredoc(renderUninstallLauncherScript())}

# --- Its AppArmor profile, and /dev/kvm ----------------------------------------------------------
put ${LAUNCHER_APPARMOR_PROFILE} 0644 ${heredoc(renderLauncherProfile())}
/usr/sbin/apparmor_parser --replace -- ${LAUNCHER_APPARMOR_PROFILE}
put ${KVM_UDEV_RULE} 0644 ${heredoc(renderKvmRule())}
reload_kvm

echo "Set up rootless VMs:"
echo "  ${LAUNCHER_PATH}, which may make user namespaces (${LAUNCHER_APPARMOR_PROFILE})"
echo "  /dev/kvm for every user (${KVM_UDEV_RULE})"
echo "  sudo sh ${LAUNCHER_UNINSTALL_PATH} removes them again."
}
`;
};

/** Removes the launcher setup; the packages stay, as other software may use them. */
export const renderUninstallLauncherScript = () => `#!/bin/sh
# Removes F10 Code's rootless VM launcher, its AppArmor profile and its /dev/kvm rule. VMs it
# runs keep running until they stop, without the profile. Run it with sudo sh. It runs nothing
# until it's all read.
${preamble("uninstall-launcher")}
[ "$#" = 0 ] || fail "it takes no arguments."

if [ -e ${LAUNCHER_APPARMOR_PROFILE} ]; then
  /usr/sbin/apparmor_parser --remove -- ${LAUNCHER_APPARMOR_PROFILE} || :
  /usr/bin/rm -f -- ${LAUNCHER_APPARMOR_PROFILE}
fi
/usr/bin/rm -f -- ${LAUNCHER_PATH} ${LAUNCHER_UNINSTALL_PATH}
/usr/bin/rmdir -- ${SYSTEM_VM_DIRECTORY} 2>/dev/null || :
if [ -e ${KVM_UDEV_RULE} ]; then
  /usr/bin/rm -f -- ${KVM_UDEV_RULE}
  reload_kvm
fi

echo "Removed ${LAUNCHER_PATH}, its AppArmor profile and the /dev/kvm rule."
}
`;
