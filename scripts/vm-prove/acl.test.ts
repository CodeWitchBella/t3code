import { assert, it } from "@effect/vitest";

import {
  type Acl,
  aclAccess,
  lookupPath,
  parseGetfacl,
  type PathLookup,
  reachable,
  subidRange,
} from "./acl.ts";

const VM = { uid: 1879100003, gids: [1879100003] };

it("reads getfacl blocks by file, with numeric ids and without defaults counting for access", () => {
  const acls = parseGetfacl(
    [
      "# file: /home/user/.f10/vm/slots/00003",
      "# owner: 1000",
      "# group: 1000",
      "user::rwx",
      "user:1879100003:--x",
      "group::---",
      "mask::--x",
      "other::---",
      "",
      "# file: /home/a\\040b",
      "# owner: 1000",
      "# group: 1000",
      "# flags: -s-",
      "user::rwx",
      "group::r-x\t#effective:r--",
      "mask::r--",
      "other::---",
      "default:user:1879100003:rwx",
      "",
    ].join("\n"),
  );
  assert.deepStrictEqual([...acls.keys()], ["/home/user/.f10/vm/slots/00003", "/home/a b"]);
  const slot = acls.get("/home/user/.f10/vm/slots/00003");
  assert.strictEqual(slot === undefined ? "" : aclAccess(slot, VM), "--x");
  const home = acls.get("/home/a b");
  assert.strictEqual(home === undefined ? "" : aclAccess(home, VM), "---");
});

it("applies owner, named user under the mask, matching groups under the mask, then other", () => {
  const base = { owner: 1000, group: 1000 };
  const entry = (tag: "user" | "group" | "mask" | "other", perms: string, id?: number) => ({
    tag,
    perms,
    isDefault: false,
    ...(id === undefined ? {} : { id }),
  });
  // Owner wins even over a more generous other.
  assert.strictEqual(
    aclAccess(
      { ...base, owner: VM.uid, entries: [entry("user", "---"), entry("other", "rwx")] },
      VM,
    ),
    "---",
  );
  // Named user, limited by the mask; other never adds to it.
  assert.strictEqual(
    aclAccess(
      {
        ...base,
        entries: [
          entry("user", "rwx"),
          entry("user", "rw-", VM.uid),
          entry("group", "---"),
          entry("mask", "r-x"),
          entry("other", "rwx"),
        ],
      },
      VM,
    ),
    "r--",
  );
  // A named group of the process's: its entry under the mask, not other's.
  assert.strictEqual(
    aclAccess(
      {
        ...base,
        entries: [
          entry("user", "rwx"),
          entry("group", "---"),
          entry("group", "rwx", VM.gids[0]),
          entry("mask", "-wx"),
          entry("other", "r--"),
        ],
      },
      VM,
    ),
    "-wx",
  );
  // Owning group without a mask: the group bits as they are.
  assert.strictEqual(
    aclAccess(
      {
        ...base,
        group: VM.uid,
        entries: [entry("user", "rwx"), entry("group", "r-x"), entry("other", "---")],
      },
      VM,
    ),
    "r-x",
  );
  // No entry matches: other, unmasked.
  assert.strictEqual(
    aclAccess(
      {
        ...base,
        entries: [
          entry("user", "rwx"),
          entry("group", "r-x", 963),
          entry("mask", "---"),
          entry("other", "r--"),
        ],
      },
      VM,
    ),
    "r--",
  );
});

it("finds where a path lookup stops for the VM's uid, and reads a user's subordinate range", () => {
  const acl = (owner: number, perms: string): Acl => ({
    owner,
    group: owner,
    entries: [
      { tag: "user", perms: "rwx", isDefault: false },
      { tag: "group", perms: "---", isDefault: false },
      { tag: "other", perms, isDefault: false },
    ],
  });
  const acls = new Map([
    ["/", acl(0, "r-x")],
    ["/var", acl(0, "r-x")],
    ["/run", acl(0, "r-x")],
    ["/run/user", acl(0, "r-x")],
    ["/run/user/1000", acl(1000, "---")],
    ["/run/user/1000/bus", acl(1000, "rw-")],
    ["/run/docker.sock", acl(0, "---")],
  ]);
  // `/var/run` is `../run`, as on Fedora and Ubuntu; anything else is no link.
  const links = new Map<string, string | null>([["/var/run", "../run"]]);
  const lookup = (file: string): PathLookup => {
    const known = new Map(links);
    for (;;) {
      const found = lookupPath(file, known);
      if ("unknown" in found) known.set(found.unknown, null);
      else if ("loop" in found) throw new Error(`a symlink loop in ${found.loop}`);
      else return found;
    }
  };
  assert.deepEqual(reachable(lookup("/run/user/1000/bus"), acls, VM, "w"), {
    reached: false,
    stop: "/run/user/1000: ---",
  });
  assert.deepEqual(reachable(lookup("/run/docker.sock"), acls, VM, "w"), {
    reached: false,
    stop: "/run/docker.sock: ---",
  });
  // Through the link: /var is searched, then /, then /run, and the socket is the real one.
  assert.deepEqual(lookup("/var/run/docker.sock"), {
    directories: ["/", "/var", "/run"],
    file: "/run/docker.sock",
  });
  assert.deepEqual(reachable(lookup("/var/run/docker.sock"), acls, VM, "w"), {
    reached: false,
    stop: "/run/docker.sock: ---",
  });
  assert.deepEqual(lookupPath("/var/run/docker.sock", new Map()), { unknown: "/var" });
  assert.deepEqual(
    lookupPath(
      "/a/b",
      new Map([
        ["/a", "/a/b"],
        ["/a/b", null],
      ]),
    ),
    {
      loop: "/a/b",
    },
  );
  assert.deepEqual(
    lookupPath(
      "/l/x",
      new Map([
        ["/l", "/run"],
        ["/run", null],
        ["/run/x", null],
      ]),
    ),
    {
      directories: ["/", "/run"],
      file: "/run/x",
    },
  );
  assert.isTrue(reachable(lookup("/run/user"), acls, VM, "x").reached);
  assert.isTrue(reachable(lookup("/home"), acls, VM, "x").reached);

  const subuid = "root:100000:65536\nisabella:524288:65536\n1000:1:1\n";
  assert.deepEqual(subidRange(subuid, { name: "isabella", uid: 1000 }), {
    start: 524_288,
    count: 65_536,
  });
  assert.deepEqual(subidRange(subuid, { name: null, uid: 1000 }), { start: 1, count: 1 });
  assert.isUndefined(subidRange(subuid, { name: "nobody", uid: 65534 }));
});
