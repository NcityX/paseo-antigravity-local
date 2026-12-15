import type { ProviderMode } from "@getpaseo/plugin/server/provider";

// Local addition (not in upstream). Each mode is enforced by agy itself through launch flags and
// session-only `--settings`; nothing here relies on prompting the model. User settings files are
// never written. Antigravity applies deny before ask before allow across every settings scope, so
// existing allow rules cannot re-enable an action these deny rules block.

export type ModeId = "read-only" | "workspace-edits" | "full-access";
export const DEFAULT_MODE: ModeId = "workspace-edits";

/** Expected `init.permission_mode` for each mode, observed with agy 1.4.12. */
export const EXPECTED_PERMISSION_MODE: Record<ModeId, string> = {
  "read-only": "request-review",
  "workspace-edits": "request-review",
  "full-access": "always-proceed",
};

const RESTRICTED_DENY = ["command(*)", "mcp(*)", "execute_url(*)"];

export const modes: readonly ProviderMode[] = [
  {
    id: "read-only",
    label: "Read only",
    icon: "ShieldCheck",
    colorTier: "safe",
    description:
      "Session deny rules write_file(*), command(*), mcp(*) and execute_url(*). Tested: file writes and shell commands are refused, also in subagents. Other native tools (notebooks, image generation, scheduling, browser) are untested. Not a sandbox; web reads follow your own rules.",
  },
  {
    id: "workspace-edits",
    label: "Workspace edits",
    icon: "ShieldPlus",
    colorTier: "moderate",
    description:
      "Antigravity accept-edits mode plus session deny rules command(*), mcp(*) and execute_url(*). Tested: workspace edits run, shell commands and writes outside the workspace are refused. Other native tools are untested. Not a sandbox.",
  },
  {
    id: "full-access",
    icon: "ShieldOff",
    colorTier: "dangerous",
    label: "Full access",
    description:
      "Starts Antigravity with --dangerously-skip-permissions. Every tool call, including shell commands and writes anywhere, runs without asking.",
    isUnattended: true,
  },
];

export function isModeId(mode: string): mode is ModeId {
  return modes.some((entry) => entry.id === mode);
}

export interface ModeLaunch {
  args: string[];
  settings?: Record<string, unknown>;
}

/** Launch flags for a mode. `readableDirectories` get explicit read grants (prompt images). */
export function modeLaunch(mode: ModeId, readableDirectories: readonly string[] = []): ModeLaunch {
  if (mode === "full-access") return { args: ["--dangerously-skip-permissions"] };
  const deny = mode === "read-only" ? ["write_file(*)", ...RESTRICTED_DENY] : RESTRICTED_DENY;
  const permissions: Record<string, string[]> = { deny };
  if (readableDirectories.length > 0)
    permissions.allow = readableDirectories.map((directory) => `read_file(${directory})`);
  // Pin the approval policy and workspace boundary so saved user settings cannot widen the mode.
  const settings = { toolPermission: "request-review", allowNonWorkspaceAccess: false, permissions };
  const args = ["--settings", JSON.stringify(settings)];
  if (mode === "workspace-edits") args.unshift("--mode", "accept-edits");
  return { args, settings };
}

export function modeNotice(mode: ModeId): { severity: "info" | "warning"; title: string; description: string } {
  switch (mode) {
    case "read-only":
      return {
        severity: "info",
        title: "Antigravity is read only",
        description:
          "Session deny rules cover file writes, commands, MCP tools and URL actions; writes and shell commands are tested. Antigravity cannot ask for approval here; refused actions appear as notices.",
      };
    case "workspace-edits":
      return {
        severity: "info",
        title: "Antigravity can edit the workspace",
        description:
          "File edits inside the workspace are allowed. Session deny rules cover commands, MCP tools and URL actions; writes outside the workspace are refused. Refused actions appear as notices.",
      };
    case "full-access":
      return {
        severity: "warning",
        title: "Antigravity is running with full access",
        description:
          "Paseo starts Antigravity with --dangerously-skip-permissions. Every tool call, including shell commands, runs without asking.",
      };
  }
}
