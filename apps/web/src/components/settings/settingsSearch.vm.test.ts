import { describe, expect, it } from "vite-plus/test";

import { searchSettings } from "./settingsSearch";

describe("searchSettings", () => {
  it("finds the VM settings by the titles shown on their pages", () => {
    for (const [title, id] of [
      ["VM isolation", "vm-isolation"],
      ["Require isolation", "vm-require-isolation"],
      ["VM threads only", "vm-threads-only"],
      ["Worktree means VM", "vm-worktree-means-vm"],
      ["Your Claude config in VMs", "vm-sync-user-config"],
      ["MCP servers in VMs", "vm-mcp-servers"],
      ["VM network allowlist", "vm-network-allowlist"],
      ["VM network credentials", "vm-network-credentials"],
      ["VM setup", "vm-setup-script"],
    ] as const) {
      expect(searchSettings(title)[0]?.id, title).toBe(id);
    }
  });
});
