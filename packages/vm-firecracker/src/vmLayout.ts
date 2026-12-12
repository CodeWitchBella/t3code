/**
 * What every VM's thread directory and unit share, whatever its isolation level.
 */

/**
 * Firecracker's working directory holds `work`, the thread directory: in the isolated launcher's
 * jail it is bound there, and contained it is a `work -> .` link the launcher makes. Every path
 * Firecracker is given starts with it, so both levels share one launch path and snapshot format.
 */
export const VM_WORK = "work";

/** Slot directories are named with 5 digits, `00000`–`99999`. */
export const SLOT_LIMIT = 100_000;

export const formatSlot = (slot: number) => String(slot).padStart(5, "0");

export type UnitSandbox = Readonly<Record<string, boolean | string | ReadonlyArray<string>>>;

/**
 * The systemd sandboxing a contained VM's unit gets, as D-Bus properties, so only booleans,
 * strings and string lists. Never `PrivateDevices=` or `ProtectClock=` here: each sets a device
 * policy, which blocks `/dev/kvm` in a user unit.
 */
export const VM_UNIT_SANDBOX = {
  NoNewPrivileges: true,
  PrivateNetwork: true,
  PrivateIPC: true,
  ProtectSystem: "strict",
  ProtectKernelTunables: true,
  ProtectKernelModules: true,
  ProtectControlGroups: true,
  ProtectHostname: true,
  LockPersonality: true,
  MemoryDenyWriteExecute: true,
  RestrictRealtime: true,
  RestrictSUIDSGID: true,
  RestrictAddressFamilies: ["AF_UNIX"],
  SystemCallArchitectures: ["native"],
} as const satisfies UnitSandbox;
