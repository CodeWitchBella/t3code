/**
 * What `vm uninstall-jailer` prints: a POSIX sh script, read and then piped into `sudo sh`, that
 * removes the jailer setup older F10 Code installed as root. F10 Code no longer runs VMs under the
 * jailer, so this only cleans up. It removes what any past install format wrote, all at fixed
 * paths, and leaves the VM launcher's own install (`vm install-launcher`) in the shared folder alone.
 */
import { LEGACY_JAILED_STATE_ROOT, legacyJailedRoot } from "./legacyJailer.ts";
import { SYSTEM_VM_DIRECTORY } from "./launcher.ts";

export interface JailerScriptUser {
  readonly name: string;
  readonly uid: number;
  readonly gid: number;
}

// The script uses the name unquoted: anything a shell would read differently is refused rather
// than escaped.
const USER_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/u;
const isId = (value: number) => Number.isSafeInteger(value) && value > 0;

/** The account a script is printed for, from its passwd entry; never root. */
export const jailerScriptUser = (input: JailerScriptUser): JailerScriptUser | undefined =>
  USER_NAME.test(input.name) && input.name !== "root" && isId(input.uid) && isId(input.gid)
    ? { name: input.name, uid: input.uid, gid: input.gid }
    : undefined;

const SYSTEMD_SYSTEM_DIRECTORY = "/etc/systemd/system";
const BUS_POLICY = "/etc/dbus-1/system.d/f10-vm.conf";
const SELINUX_MODULE = "f10-vm";
/** The user-owned folders the install made in the user's jailed root. */
const USER_FOLDERS = ["images", "layers", "agents", "claude", "slot-map"] as const;
const VM_STATES = "active,activating,deactivating,reloading";

/** `put`'s pending name for `file`, which an interrupted install may have left. */
const pending = (file: string) => {
  const slash = file.lastIndexOf("/");
  return `${file.slice(0, slash)}/.${file.slice(slash + 1)}.f10-new`;
};

/**
 * Removes `user`'s jailer setup, polkit rule first. The user's folders are emptied as the user (a
 * link swapped in mid-walk is followed with their rights only), then removed by root by name; the
 * template, which systemd may need to clean a slot, and the reserved uids go after. The binaries,
 * bus policy and SELinux module go with the last user's setup.
 */
export const renderUninstallJailerScript = (user: JailerScriptUser) => {
  const root = legacyJailedRoot(LEGACY_JAILED_STATE_ROOT, user.uid);
  const unit = `${SYSTEMD_SYSTEM_DIRECTORY}/f10-vm-${user.uid}@.service`;
  const rule = `/etc/polkit-1/rules.d/50-f10-vm-${user.uid}.rules`;
  const selinuxModule = `${SYSTEM_VM_DIRECTORY}/${SELINUX_MODULE}.cil`;
  const binaries = ["jailer", "firecracker", "VERSION"].map(
    (name) => `${SYSTEM_VM_DIRECTORY}/${name}`,
  );
  const stores = USER_FOLDERS.map((folder) => `"$root/${folder}"`).join(" ");
  return `#!/bin/sh
# Removes the Firecracker jailer setup an older F10 Code installed for ${user.name} (uid ${user.uid}).
# F10 Code no longer uses it: VMs run isolated or contained, without root.
#
# Before you run this, start each of your VM threads once (send a message or open a terminal):
# F10 Code copies a jailed VM's disk into your T3 home on its next start. Disks still only in ${root} are lost with --yes.
#
# Printed by \`vm uninstall-jailer\`, which ran as ${user.name}; pipe it into sudo sh. With no
# arguments it refuses while ${root} holds a VM's disk: \`sudo sh -s -- --yes\` deletes them,
# \`sudo sh -s -- --keep-data\` keeps them. It removes:
#   - ${rule} and ${unit}
#   - ${root}, with its disks unless --keep-data, and its uninstall script
#   - the uids reserved for ${user.name}'s jailed VMs: the f10-vm-${user.name} lines of /etc/subuid
#     and /etc/subgid, and its line in ${LEGACY_JAILED_STATE_ROOT}/uid-ranges
#   - once no other user's setup is left: ${binaries.join(", ")},
#     ${BUS_POLICY}, the SELinux module ${SELINUX_MODULE}, and ${LEGACY_JAILED_STATE_ROOT}
# It leaves the VM launcher (\`vm install-launcher\`) in ${SYSTEM_VM_DIRECTORY} alone. It runs nothing until
# it's all read.
{
set -eu
PATH=/usr/bin:/usr/sbin
export PATH
umask 022
cd /

user=${user.name}
uid=${user.uid}
gid=${user.gid}
root=${root}
libexec=${SYSTEM_VM_DIRECTORY}
ranges=${LEGACY_JAILED_STATE_ROOT}/uid-ranges

fail() {
  printf 'uninstall-jailer: %s\\n' "$1" >&2
  exit 1
}

# --- Checks -------------------------------------------------------------------------------------
[ "$(/usr/bin/id -u)" = 0 ] || fail "run this as root, with sudo sh."
[ "$(/usr/bin/id -u -- "$user" 2>/dev/null)" = "$uid" ] &&
  [ "$(/usr/bin/id -g -- "$user" 2>/dev/null)" = "$gid" ] ||
  fail "$user is no longer uid $uid with group $gid: print this script again."
running=$(/usr/bin/systemctl list-units --plain --no-legend --state=${VM_STATES} \\
  'f10-vm-${user.uid}@*.service')
[ -z "$running" ] || fail "jailed VMs are running:
$running
Stop them first (Stop VM, or stop F10 Code), then run this again."
case "$#:\${1-}" in
  0:) data=refuse ;;
  1:--yes) data=delete ;;
  1:--keep-data) data=keep ;;
  *) fail "it takes --yes to delete the jailed VMs' disks, or --keep-data to keep them, and nothing else." ;;
esac
if [ "$data" = refuse ]; then
  for thread in "$root"/threads/* "$root"/slots/*; do
    if [ -e "$thread" ] || [ -L "$thread" ]; then
      fail "this would delete $root, with your jailed VMs' disks. Start each VM thread in F10 Code once first (send a message or open a terminal), which copies its disk into your T3 home. Then run this again with --yes to delete them, or with --keep-data to keep them."
    fi
  done
fi

# --- Helpers ------------------------------------------------------------------------------------

# shadow-utils' lock on /etc/subuid or /etc/subgid, removed on any exit.
held=
release() {
  if [ -n "$held" ]; then /usr/bin/rm -f -- "$held"; fi
  held=
}
trap release EXIT
trap 'exit 1' HUP INT TERM

# Writes standard input to $1, root's with mode $2, through a new file beside it renamed over it,
# so nothing ever reads half of it.
put() {
  pending="\${1%/*}/.\${1##*/}.f10-new"
  /usr/bin/rm -f -- "$pending"
  /usr/bin/cat >"$pending"
  /usr/bin/chown -- 0:0 "$pending"
  /usr/bin/chmod -- "$2" "$pending"
  /usr/bin/mv -f -T -- "$pending" "$1"
}

# Holds the lock every user's install and uninstall took for the registry and the subid files.
lock_ranges() {
  exec 9>>"$ranges.lock"
  /usr/bin/flock 9
}

# Takes $1's lock as shadow-utils (useradd, usermod) does: a link named $1.lock to a file holding
# the pid, which fails while another holds it.
lock_shadow() {
  mine="$1.$$"
  printf '%s' "$$" >"$mine"
  tries=0
  until /usr/bin/ln -- "$mine" "$1.lock" 2>/dev/null; do
    tries=$((tries + 1))
    if [ "$tries" -ge 5 ]; then
      /usr/bin/rm -f -- "$mine"
      fail "$1.lock is held: another program is changing $1. Run this again once it's done, or remove $1.lock if nothing is."
    fi
    /usr/bin/sleep 1
  done
  held="$1.lock"
  /usr/bin/rm -f -- "$mine"
}

# Drops the f10-vm-$user line from $1 (/etc/subuid or /etc/subgid), keeping every other line. A
# new file renamed over it keeps its owner, mode and label.
drop_subids() {
  [ -f "$1" ] || return 0
  lock_shadow "$1"
  if ! /usr/bin/awk -F: -v name="f10-vm-$user" '$1 == name { found = 1 } END { exit !found }' "$1"; then
    release
    return 0
  fi
  pending="\${1%/*}/.\${1##*/}.f10-new"
  /usr/bin/rm -f -- "$pending"
  /usr/bin/awk -F: -v name="f10-vm-$user" '$1 != name' "$1" >"$pending"
  /usr/bin/chown -- "$(/usr/bin/stat -c '%u:%g' -- "$1")" "$pending"
  /usr/bin/chmod -- "$(/usr/bin/stat -c '%a' -- "$1")" "$pending"
  /usr/bin/mv -f -T -- "$pending" "$1"
  release
  if [ -e /sys/fs/selinux/enforce ]; then /usr/sbin/restorecon -- "$1"; fi
}

# Labels what is left of ${LEGACY_JAILED_STATE_ROOT} by the SELinux policy now loaded: what root owns by
# root, never recursively, and $user's folders recursively as $user, so a link swapped in mid-walk
# is followed with their rights only.
relabel() {
  for folder in ${LEGACY_JAILED_STATE_ROOT} "$ranges" "$ranges.lock" "$root" "$root/threads" "$root/slots"; do
    if [ -e "$folder" ] && [ ! -L "$folder" ]; then /usr/sbin/restorecon -- "$folder"; fi
  done
  set --
  for folder in "$root"/threads/* "$root"/slots/* ${stores}; do
    if [ -d "$folder" ] && [ ! -L "$folder" ]; then set -- "$@" "$folder"; fi
  done
  if [ "$#" -gt 0 ]; then
    /usr/sbin/runuser -u "$user" -- /usr/sbin/restorecon -R -- "$@" ||
      echo "Some of $user's files under $root kept an old SELinux label." >&2
  fi
}

# --- The polkit rule first, so none of the user's VMs starts again, then the marker ---------------
/usr/bin/rm -f -- ${rule} ${pending(rule)}
# One started since the check above: nothing could stop it once the rule is gone.
/usr/bin/systemctl stop 'f10-vm-${user.uid}@*.service'
/usr/bin/rm -f -- "$root/VERSION" "$root/.VERSION.f10-new"

if [ "$data" = keep ]; then
  echo "Kept $root. Its VM folders are $user's, in a folder only root can change. To delete them"
  echo "later, print this script again with vm uninstall-jailer and pipe it into sudo sh -s -- --yes."
else
  # --- The user's folders: emptied as ${user.name}, then removed by root by name --------------------
  set --
  for folder in "$root"/threads/* ${stores}; do
    if [ -d "$folder" ] && [ ! -L "$folder" ]; then set -- "$@" "$folder"; fi
  done
  if [ "$#" -gt 0 ]; then
    /usr/sbin/runuser -u "$user" -- /usr/bin/find "$@" -xdev -mindepth 1 -delete
    /usr/bin/rmdir -- "$@"
  fi
  # A slot can also hold what its VM's own uid made, which $user can't remove: then systemd removes
  # the slot's state directory as root, never following links, by the template still loaded. Once
  # the template is gone (after --keep-data), such a slot is kept and reported below.
  for slot in "$root"/slots/*; do
    if [ -d "$slot" ] && [ ! -L "$slot" ]; then
      /usr/sbin/runuser -u "$user" -- /usr/bin/find "$slot" -xdev -mindepth 1 -delete 2>/dev/null || :
      if ! /usr/bin/rmdir -- "$slot" 2>/dev/null; then
        case "\${slot##*/}" in
          [0-9][0-9][0-9][0-9][0-9])
            if [ -f ${unit} ]; then
              /usr/bin/systemctl clean --what=state "f10-vm-$uid@\${slot##*/}.service" || :
            fi
            ;;
        esac
      fi
    fi
  done
  /usr/bin/rm -f -- "$root/uninstall" "$root/.uninstall.f10-new"
  # Something F10 Code didn't make keeps its folder, without stopping the rest of the removal.
  kept=
  for folder in "$root/slots" "$root/threads" "$root"; do
    if [ -d "$folder" ] && ! /usr/bin/rmdir -- "$folder"; then
      kept=$folder
      break
    fi
  done
  if [ -z "$kept" ]; then
    echo "Deleted $root, with the jailed VMs' disks."
  else
    echo "Deleted the jailed VMs' disks, but kept $kept: it holds files F10 Code didn't put there." >&2
  fi
fi

# --- The template, now that nothing needs it, then the uids reserved for it ---------------------
/usr/bin/rm -f -- ${unit} ${pending(unit)}
if [ -d ${LEGACY_JAILED_STATE_ROOT} ]; then
  lock_ranges
  if [ -f "$ranges" ]; then
    /usr/bin/awk -v uid="$uid" '$1 != uid' "$ranges" | put "$ranges" 0644
  fi
fi
drop_subids /etc/subuid
drop_subids /etc/subgid

# --- Shared by every user's setup: removed with the last one -------------------------------------
shared=no
for template in ${SYSTEMD_SYSTEM_DIRECTORY}/f10-vm-[0-9]*@.service; do
  if [ -e "$template" ]; then shared=yes; fi
done
if [ "$shared" = no ]; then
  /usr/bin/rm -f -- ${BUS_POLICY} ${pending(BUS_POLICY)}
  # After every polkit rule, whose template check it served.
  if [ -x /usr/sbin/semodule ] && /usr/sbin/semodule -l | /usr/bin/grep -qx ${SELINUX_MODULE}; then
    /usr/sbin/semodule -r ${SELINUX_MODULE}
    # What's kept goes back to the labels the policy now gives it, as the user for their files.
    if [ -d ${LEGACY_JAILED_STATE_ROOT} ]; then relabel; fi
  fi
  if [ ! -s "$ranges" ]; then /usr/bin/rm -f -- "$ranges" "$ranges.lock" ${pending(`${LEGACY_JAILED_STATE_ROOT}/uid-ranges`)}; fi
  # Only the jailer's own files: the launcher's root install shares the folder.
  /usr/bin/rm -f -- ${[...binaries, selinuxModule].flatMap((file) => [file, pending(file)]).join(" ")}
  /usr/bin/rmdir -- "$libexec" 2>/dev/null || :
  /usr/bin/rmdir -- ${LEGACY_JAILED_STATE_ROOT} 2>/dev/null || :
fi

/usr/bin/systemctl daemon-reload
/usr/bin/busctl call org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus ReloadConfig

echo "Removed the jailer setup of $user (uid $uid)."
if [ "$shared" = no ]; then echo "Removed the jailer from $libexec, and ${BUS_POLICY}, unused by anyone else."; fi
}
`;
};
