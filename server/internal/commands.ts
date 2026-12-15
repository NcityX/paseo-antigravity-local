import type { ProviderCommand, ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { modeLaunch, type ModeId } from "./modes.js";
import { probe } from "./process.js";
import { AntigravityError } from "./wire.js";

// Local addition (not in upstream). agy answers these read-only slash commands in print mode
// without starting a turn, spending quota or creating a conversation. They cannot be sent inside
// the stream-json session, so each runs as its own short `agy -p /<name>` process.
export const NATIVE_COMMANDS: readonly ProviderCommand[] = [
  { name: "usage", description: "Antigravity quota remaining for this account" },
  { name: "credits", description: "Antigravity credits remaining" },
  { name: "permissions", description: "Permission rules in effect for this session" },
  { name: "model", description: "Model Antigravity resolves for this session" },
  { name: "effort", description: "Thinking levels available for the selected model" },
  { name: "skills", description: "Skills Antigravity can load in this workspace" },
  { name: "agents", description: "Custom agents available in this workspace" },
  { name: "hooks", description: "Configured Antigravity hooks" },
];

export interface CommandContext {
  launch: ProviderLaunch;
  cwd: string;
  env: Readonly<Record<string, string>>;
  mode: ModeId;
  slug?: string;
  effort?: string;
  readableDirectories?: readonly string[];
}

export function commandArgs(name: string, context: CommandContext): string[] {
  const args = ["-p", `/${name}`, "--output-format", "json"];
  // Shown rules include the session-only deny rules for the selected mode.
  if (name === "permissions") args.push(...modeLaunch(context.mode, context.readableDirectories).args);
  if ((name === "model" || name === "effort") && context.slug) {
    args.push("--model", context.slug);
    if (context.effort) args.push("--effort", context.effort);
  }
  return args;
}

export async function runNativeCommand(
  name: string,
  argumentsText: string,
  context: CommandContext,
): Promise<string> {
  if (!NATIVE_COMMANDS.some((command) => command.name === name))
    throw new AntigravityError(`/${name} is not available in Paseo for Antigravity`, "UNSUPPORTED_COMMAND");
  if (argumentsText.trim())
    throw new AntigravityError(
      `/${name} only reports here; change settings with Paseo's model, thinking and mode controls`,
      "UNSUPPORTED_COMMAND",
    );
  const output = await probe({
    launch: context.launch,
    args: commandArgs(name, context),
    cwd: context.cwd,
    env: context.env,
    timeoutMs: 30_000,
  });
  return formatCommandOutput(name, output);
}

export function formatCommandOutput(name: string, output: string): string {
  let payload: { status?: string; response?: string; error?: string };
  try {
    payload = JSON.parse(output.trim().split(/\r?\n/).pop() ?? "");
  } catch {
    throw new AntigravityError(`Invalid \`agy -p /${name}\` output`, "INVALID_COMMAND_OUTPUT");
  }
  if (payload.status !== "SUCCESS")
    throw new AntigravityError(payload.error || `/${name} failed`, "COMMAND_FAILED");
  const response = (payload.response ?? "").trim();
  if (!response) return `/${name}: nothing to report.`;
  return `\`\`\`\n${response.replace(/\t/g, "  ")}\n\`\`\``;
}
