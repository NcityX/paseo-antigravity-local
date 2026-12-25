import type { AcpOptions } from "../settings.js";
import { systemPromptBridge } from "./system-prompt-bridge.js";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import type { ProviderCatalog, ProviderLaunch, ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { annotateModes, guardConnection, nativeEditCard } from "./acp-provider.js";
import { buildModels, parseModels, parseVersion, type ListedModel } from "./internal/catalog.js";
import { probe } from "./internal/process.js";
import { defaultCommand } from "./provider.js";
import { accountEnv, DEFAULT_ACCOUNT, hostEnv, providerId, type AgyAccount } from "./accounts.js";

const ACP_ARGS = ["acp", "--stdio"] as const;

export function withModelThinking(catalog: ProviderCatalog, listed: readonly ListedModel[]): ProviderCatalog {
  const cliModels = new Map(buildModels(listed, new Map()).map((model) => [model.id, model]));
  return {
    ...catalog,
    modes: annotateModes(catalog).modes,
    defaultMode: catalog.modes.some((mode) => mode.id === "default") ? "default" : undefined,
    // The SDK exposes the current model's native choices as a global list. Assign them only to
    // that model, and use actual CLI variants for the other models the ACP session advertises.
    thinkingOptions: [],
    defaultThinkingOption: undefined,
    models: catalog.models.map((model) => {
      const current = model.id === catalog.defaultModel;
      const thinkingOptions = current
        ? catalog.thinkingOptions?.map((option) => ({ ...option }))
        : cliModels.get(model.id)?.thinkingOptions?.map(({ id, label }) => ({ id, label }));
      return {
        ...model,
        thinkingOptions,
        ...(current && catalog.defaultThinkingOption ? { defaultThinkingOptionId: catalog.defaultThinkingOption } : {}),
      };
    }),
  };
}

/** agy parses Go-style flags, so one or two leading dashes and either separator select the bypass. */
export function isPermissionBypass(arg: string): boolean {
  return /^--?dangerously[-_]skip[-_]permissions(?:=|$)/.test(arg);
}

export function acpArgs(args: readonly string[], flags: AcpOptions): string[] {
  const result = [...args];
  for (const [name, enabled] of [["process-per-session", flags.processPerSession], ["sandbox", flags.sandbox]] as const) {
    if (!enabled || args.some(arg => arg.startsWith("-") && arg.split("=")[0].replace(/^--?/, "").replaceAll("_", "-") === name)) continue;
    const end = result.indexOf("--");
    result.splice(end < 0 ? result.length : end, 0, "--" + name);
  }
  return result;
}

export function createAgyAcpProvider(
  command = defaultCommand(),
  account: AgyAccount = DEFAULT_ACCOUNT,
  readFlags?: () => Promise<AcpOptions>,
): ProviderRegistration {
  const registration = runAcpProvider({
    id: providerId(account),
    label: account.name ? `Antigravity Local (agy ACP, ${account.name})` : "Antigravity Local (agy ACP)",
    description: "Google Antigravity CLI with ACP approvals, model-specific thinking and conversation history.",
    icon: "icon.svg",
    command: [command, ...ACP_ARGS],
    acpOptions: { startupTimeoutMs: 15_000 },
    transformers: [{ toolCall: nativeEditCard }],
  });
  const defaultLaunch = (): ProviderLaunch => ({
    command,
    args: [...ACP_ARGS],
    env: hostEnv(),
  });
  // An extra account always runs under its own HOME, including daemon-resolved launches.
  const forAccount = (launch: ProviderLaunch): ProviderLaunch =>
    account.dir ? { ...launch, env: accountEnv(account, { ...hostEnv(), ...launch.env }) } : launch;
  const unsafeLaunch = (launch: ProviderLaunch) => launch.args.some(isPermissionBypass);
  return {
    ...registration,
    async status({ launch: requested = defaultLaunch() }) {
      const launch = forAccount(requested);
      if (unsafeLaunch(launch)) {
        return { available: false, diagnostic: "Antigravity Local (agy ACP) requires permission approvals. Remove --dangerously-skip-permissions." };
      }
      try {
        const version = parseVersion((await probe({ launch: { ...launch, args: [] }, args: ["--version"] })).trim());
        if (version && (version[0] > 1 || (version[0] === 1 && (version[1] > 5 || (version[1] === 5 && version[2] >= 13))))) {
          return { available: true };
        }
      } catch {
        // A missing binary and a failed version probe share the same setup guidance.
      }
      return { available: false, diagnostic: "Install Antigravity CLI 1.5.13 or later and sign in with agy." };
    },
    async connect(request) {
      const base = forAccount(request.launch ?? defaultLaunch());
      const launch = readFlags ? { ...base, args: acpArgs(base.args, await readFlags()) } : base;
      if (unsafeLaunch(launch)) throw new Error("Permission bypass is disabled for Antigravity Local (agy ACP).");
      if (!request.capabilities.includes("permission")) {
        throw new Error("Antigravity Local (agy ACP) requires a Paseo host that can display permission requests.");
      }
      const connection = guardConnection(await registration.connect({ ...request, launch }), {
        workflowBootstrap: false,
        async mapCatalog(catalog, cwd) {
          let listed: ListedModel[] = [];
          // Only enrich from a CLI invocation in the same environment. Custom ACP flags may
          // select a different data directory or identity than plain `agy models`.
          if (base.args.every((arg) => arg === "acp" || arg === "--stdio" || arg === "--disable-telemetry")) {
            try {
              listed = parseModels(await probe({ launch: { ...launch, args: [] }, args: ["models"], cwd, timeoutMs: 8_000 }));
            } catch {
              // The ACP catalog remains usable; the session supplies its own thinking choices.
            }
          }
          return withModelThinking(catalog, listed);
        },
      });
      const bridge = systemPromptBridge();
      return {
        ...connection,
        send(message) {
          const input = bridge(message);
          if (input.type === "session.open") {
            const settings = { ...input.config.settings };
            // ACP advertises mode twice; the standard mode picker is authoritative.
            delete settings.mode;
            const mode = input.config.mode ?? "default";
            return connection.send({ ...input, config: { ...input.config, mode, settings } });
          }
          if (input.type === "session.configure" && input.changes.settings && "mode" in input.changes.settings) {
            throw new Error("Change Antigravity permissions using the mode picker.");
          }
          return connection.send(input);
        },
      };
    },
  };
}
