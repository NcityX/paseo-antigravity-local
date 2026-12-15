// Local addition (not in upstream). Antigravity Local over Google's official ACP server
// (registry id antigravity-acp). Paseo's SDK ACP runtime maps ACP permission requests,
// thoughts, plans, tool calls, commands, config options and session load/list; this file only
// supplies the official server, an honest sign-in status, risk tiers for its modes and native
// create_file bytes on its edit card.
import { existsSync, readFileSync } from "node:fs";
import { lstat, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runAcpProvider, type AcpToolCallSnapshot, type AcpTransformer } from "@getpaseo/plugin/server/acp";
import type {
  ProviderCatalog,
  ProviderCommand,
  ProviderConfigState,
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderMode,
  ProviderRegistration,
  ProviderStatus,
} from "@getpaseo/plugin/server/provider";

export const ACP_SERVER_VERSION = "1.4.5";
const LOGIN_HELPER = "node <plugin>/tools/acp-login.mjs";

export function defaultAcpServer(home = os.homedir()): string {
  return path.join(home, ".local", "opt", "agy-acp-server", ACP_SERVER_VERSION, "agy_acp_server.par");
}

export function acpSettingsPath(env: Readonly<Record<string, string | undefined>> = process.env, home = os.homedir()): string {
  return path.join(env.GEMINI_HOME || path.join(home, ".gemini"), "antigravity-acp", "settings.json");
}

/** Reads only the auth method name from the server's settings; tokens live elsewhere and are never read. */
export function selectedAuthType(settingsPath: string): string | null {
  if (!existsSync(settingsPath)) return null;
  const text = readFileSync(settingsPath, "utf8");
  return /["']?type["']?\s*:\s*["']?([a-z-]+)/.exec(/auth["']?\s*:\s*\{([^}]*)\}/s.exec(text)?.[1] ?? "")?.[1] ?? null;
}

export function acpStatus(command: string | undefined, settingsPath: string): ProviderStatus {
  if (!command || (path.isAbsolute(command) && !existsSync(command)))
    return {
      available: false,
      diagnostic: `The official Antigravity ACP server is not installed at ${command ?? defaultAcpServer()}. Install agy-acp-server ${ACP_SERVER_VERSION} from the ACP registry (antigravity-acp).`,
    };
  const auth = selectedAuthType(settingsPath);
  if (!auth)
    return {
      available: false,
      diagnostic: `The Antigravity ACP server keeps its own Google sign-in, separate from the agy CLI. Run \`${LOGIN_HELPER}\` once and finish the consent in the browser.`,
    };
  return { available: true };
}

// ACP 1.4.5 advertises default ("Default permission prompt flow"), auto_edit ("Auto-approve
// file edit tools") and yolo ("Auto-approve all tools"). Unknown modes pass through untouched.
const MODE_TIERS: Record<string, Pick<ProviderMode, "colorTier" | "icon" | "isUnattended">> = {
  default: { colorTier: "safe", icon: "Shield" },
  auto_edit: { colorTier: "moderate", icon: "ShieldPlus" },
  "accept-edits": { colorTier: "moderate", icon: "ShieldPlus" },
  auto: { colorTier: "moderate", icon: "ShieldPlus" },
  yolo: { colorTier: "dangerous", icon: "ShieldOff", isUnattended: true },
};

export function annotateModes(catalog: ProviderCatalog): ProviderCatalog {
  return {
    ...catalog,
    modes: catalog.modes.map((mode) => ({ ...mode, ...MODE_TIERS[mode.id], ...pick(mode) })),
  };
}

// Keep anything the server already said about a mode.
function pick(mode: ProviderMode): Partial<ProviderMode> {
  const kept: Partial<ProviderMode> = {};
  if (mode.colorTier) kept.colorTier = mode.colorTier;
  if (mode.icon) kept.icon = mode.icon;
  if (mode.isUnattended !== undefined) kept.isUnattended = mode.isUnattended;
  return kept;
}

// Observed with 1.4.5 create_file (live ACP probe, not shipped): the approval
// request ("Run create_file?") carries the proposed file twice, as an ACP `diff` content block and
// as rawInput {TargetFile, CodeContent}, then ends failed "approved but never executed". The write
// runs under another ID ("Running edit_file") whose rawInput is only {file_path}. The SDK drops ACP
// `content` and reads edits from input.filePath/oldString/newString, so neither card had a diff.
// The request card gets its own native bytes (no oldString: nothing says what was there before);
// the path-only card becomes a generic tool card instead of an empty edit. IDs are never joined.
type Json = AcpToolCallSnapshot["input"];

function record(value: Json): Record<string, Json> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
}

export function nativeEditCard(toolCall: AcpToolCallSnapshot): AcpToolCallSnapshot {
  if (toolCall.kind !== "edit") return toolCall;
  const input = record(toolCall.input);
  if (!input) return toolCall;
  const { TargetFile, CodeContent } = input;
  if (typeof TargetFile === "string" && typeof CodeContent === "string")
    return { ...toolCall, input: { ...input, filePath: TargetFile, newString: CodeContent } };
  const keys = Object.keys(input);
  if (keys.length === 1 && typeof input.file_path === "string") return { ...toolCall, kind: "other" };
  return toolCall;
}

const transformers: readonly AcpTransformer[] = [
  { discover: (catalog) => annotateModes(catalog), toolCall: (toolCall) => nativeEditCard(toolCall) },
];

// Live 1.4.5 sends the mode twice: as ACP `modes` and as a `mode`-category config option. The SDK
// shows the option as an extra "Mode" setting, and `session/set_mode` does not refresh it
// (observed: no config_option_update), so that copy goes stale. Only the published config state
// is filtered; the SDK keeps its own transport, per-session env/cwd, permissions and lifecycle.
export function withoutDuplicateMode(config: ProviderConfigState): ProviderConfigState {
  const modeIds = new Set(config.modes.map((mode) => mode.id));
  if (modeIds.size === 0) return config;
  const settings = config.settings.filter(
    (setting) =>
      !(
        setting.type === "select" &&
        setting.options.length === modeIds.size &&
        setting.options.every((option) => modeIds.has(option.value))
      ),
  );
  return settings.length === config.settings.length ? config : { ...config, settings };
}

// Observed with 1.4.5 (initialization-only live canaries, not shipped): `session/new` and session
// load write `skills/system/run-workflow/SKILL.md` into the session cwd. If that directory already
// exists it is replaced: an owner SKILL.md is overwritten and other files in it are deleted. A
// symlinked ancestor is followed out of the workspace. An identical file is left untouched.
export const BOOTSTRAP_PATH = ["skills", "system", "run-workflow"] as const;
export const BOOTSTRAP_FILE = "SKILL.md";

export type BootstrapCheck =
  | { ok: true; existing: "absent" | "empty" | "identical" }
  | {
      ok: false;
      code: "symlink" | "not-directory" | "occupied" | "needs-template" | "unreadable";
      reason: string;
    };

/** lstat that treats only a confirmed ENOENT as absent; every other failure propagates. */
async function lstatOrAbsent(target: string) {
  try {
    return await lstat(target);
  } catch (error) {
    if (error && typeof error === "object" && (error as { code?: unknown }).code === "ENOENT") return null;
    throw error;
  }
}

/** Decides whether opening a session in `cwd` would leave owner files intact; fails closed. */
export async function checkBootstrap(cwd: string, kernelSkill: Buffer | null): Promise<BootstrapCheck> {
  const shown = path.join(...BOOTSTRAP_PATH);
  const occupied: BootstrapCheck = {
    ok: false,
    code: "occupied",
    reason: `${shown}/ already holds files that are not Antigravity's current ${BOOTSTRAP_FILE}; starting a session would replace that directory. Move it away first.`,
  };
  try {
    let current = cwd;
    for (const part of BOOTSTRAP_PATH) {
      current = path.join(current, part);
      const stat = await lstatOrAbsent(current);
      if (!stat) return { ok: true, existing: "absent" };
      if (stat.isSymbolicLink())
        return {
          ok: false,
          code: "symlink",
          reason: `${path.relative(cwd, current)} is a symlink; Antigravity would write its ${shown}/${BOOTSTRAP_FILE} through it, outside the workspace.`,
        };
      if (!stat.isDirectory())
        return { ok: false, code: "not-directory", reason: `${path.relative(cwd, current)} is not a directory; Antigravity needs ${shown}/ there.` };
    }
    // The server replaces this whole directory, so inspect every entry before anything else.
    const entries = await readdir(current);
    if (entries.length === 0) return { ok: true, existing: "empty" };
    if (entries.length !== 1 || entries[0] !== BOOTSTRAP_FILE) return occupied;
    const file = path.join(current, BOOTSTRAP_FILE);
    const stat = await lstat(file);
    if (stat.isSymbolicLink())
      return { ok: false, code: "symlink", reason: `${path.relative(cwd, file)} is a symlink; Antigravity would replace it.` };
    if (!stat.isFile()) return occupied;
    if (kernelSkill === null)
      return { ok: false, code: "needs-template", reason: `Could not compare ${shown}/${BOOTSTRAP_FILE} with Antigravity's current file.` };
    return (await readFile(file)).equals(kernelSkill) ? { ok: true, existing: "identical" } : occupied;
  } catch (error) {
    return {
      ok: false,
      code: "unreadable",
      reason: `Could not inspect ${shown}/ (${error instanceof Error ? error.message : String(error)}); not starting Antigravity there.`,
    };
  }
}

const COMMAND_NOTES: Record<string, string> = {
  plan: "Runs the task with the usual approvals; Antigravity sends no separate plan to approve.",
  logout: "Signs the Antigravity ACP server out of Google; sign in again with tools/acp-login.mjs.",
};

function describeCommands(commands: readonly ProviderCommand[]): ProviderCommand[] {
  return commands.map((command) =>
    COMMAND_NOTES[command.name] ? { ...command, description: COMMAND_NOTES[command.name] } : command,
  );
}

export interface GuardOptions {
  /** Private directory for catalog discovery; defaults to a fresh temp directory per request. */
  discoveryDirectory?: () => Promise<string>;
  /** The separate 1.4.5 server writes a workflow skill. agy ACP keeps its built-ins outside the workspace. */
  workflowBootstrap?: boolean;
  mapCatalog?: (catalog: ProviderCatalog, cwd: string) => Promise<ProviderCatalog>;
}

/**
 * Wraps the SDK connection without replacing its transport: catalog discovery runs in a private
 * temp cwd (never the caller's project), session opens are refused when the bootstrap write would
 * replace owner files or leave the workspace, and published config/commands are clarified.
 */
export function guardConnection(connection: ProviderConnection, options: GuardOptions = {}): ProviderConnection {
  const workflowBootstrap = options.workflowBootstrap ?? true;
  const listeners = new Set<(event: ProviderEvent) => void>();
  const discoveries = new Map<string, string>();
  const discoveryWaiters = new Map<string, () => void>();
  let kernelSkill: Buffer | null = null;
  const makeDirectory =
    options.discoveryDirectory ??
    (async () => realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-antigravity-acp-discovery-"))));
  const emit = (event: ProviderEvent) => {
    for (const listener of listeners) listener(event);
  };
  const finishDiscovery = async (requestId: string) => {
    const directory = discoveries.get(requestId);
    if (!directory) return;
    discoveries.delete(requestId);
    if (workflowBootstrap) {
      const skill = await readFile(path.join(directory, ...BOOTSTRAP_PATH, BOOTSTRAP_FILE)).catch(() => null);
      if (skill) kernelSkill = skill;
    }
    await rm(directory, { recursive: true, force: true });
    discoveryWaiters.get(requestId)?.();
    discoveryWaiters.delete(requestId);
  };
  const internal = new Set<string>();
  connection.onEvent((event) => {
    const requestId = "requestId" in event ? event.requestId : undefined;
    if (requestId && discoveries.has(requestId) && (event.type === "catalog" || event.type === "request.failed")) {
      const directory = discoveries.get(requestId)!;
      void (async () => {
        try {
          let catalog: ProviderCatalog | undefined;
          try {
            if (event.type === "catalog" && options.mapCatalog) catalog = await options.mapCatalog(event.catalog, directory);
          } finally {
            await finishDiscovery(requestId);
          }
          if (!internal.delete(requestId)) emit(catalog ? { type: "catalog", requestId, catalog } : event);
        } catch (error) {
          discoveryWaiters.get(requestId)?.();
          discoveryWaiters.delete(requestId);
          if (!internal.delete(requestId)) {
            emit({ type: "request.failed", requestId, error: { message: error instanceof Error ? error.message : String(error) } });
          }
        }
      })();
      return;
    }
    if (event.type === "session.config") emit({ ...event, config: withoutDuplicateMode(event.config) });
    else if (event.type === "session.commands" && workflowBootstrap) emit({ ...event, commands: describeCommands(event.commands) });
    else {
      emit(event);
      if (event.type === "session.opened" && workflowBootstrap)
        emit({
          type: "session.notice",
          sessionId: event.sessionId,
          notice: {
            id: `${event.sessionId}:bootstrap`,
            severity: "info",
            title: "Antigravity added its workflow skill",
            description: `The ACP server keeps ${path.join(...BOOTSTRAP_PATH, BOOTSTRAP_FILE)} in this workspace.`,
          },
        });
    }
  });
  async function discover(input: Extract<ProviderInput, { type: "catalog" }>, hidden: boolean): Promise<void> {
    const directory = await makeDirectory();
    discoveries.set(input.requestId, directory);
    if (hidden) internal.add(input.requestId);
    const done = new Promise<void>((resolve) => discoveryWaiters.set(input.requestId, resolve));
    try {
      await connection.send({ ...input, cwd: directory });
    } catch (error) {
      discoveries.delete(input.requestId);
      internal.delete(input.requestId);
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
    if (hidden) await done;
  }
  return {
    get version() {
      return connection.version;
    },
    get capabilities() {
      return connection.capabilities;
    },
    async send(input) {
      if (input.type === "catalog") return discover(input, false);
      if (input.type === "session.open" && workflowBootstrap) {
        const target = input.config.cwd;
        let check = await checkBootstrap(target, kernelSkill);
        // An existing directory can only be matched against the kernel's own bytes.
        if (!check.ok && check.code === "needs-template") {
          await discover({ type: "catalog", requestId: `bootstrap-${input.requestId}` }, true);
          check = await checkBootstrap(target, kernelSkill);
        }
        if (!check.ok) {
          emit({ type: "request.failed", requestId: input.requestId, error: { message: check.reason, code: "BOOTSTRAP_COLLISION" } });
          return;
        }
      }
      return connection.send(input);
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      try {
        await connection.close();
      } finally {
        // The SDK suppresses late events after close, so discovery may not have emitted a result.
        await Promise.all([...discoveries.keys()].map(finishDiscovery));
      }
    },
  };
}

export function createAntigravityAcpProvider(command = defaultAcpServer(), guard: GuardOptions = {}): ProviderRegistration {
  const registration = runAcpProvider({
    id: "antigravity-local",
    label: "Antigravity Local",
    description:
      "Google's official Antigravity ACP server with tool approvals, single-choice questions and thinking levels. Sessions add skills/system/run-workflow/SKILL.md to the workspace.",
    icon: "icon.svg",
    command: [command],
    acpOptions: { workspaceOnlyCatalog: false },
    transformers,
  });
  return {
    ...registration,
    async connect(request) {
      return guardConnection(await registration.connect(request), guard);
    },
    async status({ launch }) {
      return acpStatus(launch?.command, acpSettingsPath(launch ? { ...process.env, ...launch.env } : process.env));
    },
  };
}
