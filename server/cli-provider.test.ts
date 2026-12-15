import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  PROVIDER_CAPABILITIES,
  ProviderEventSchema,
  type ProviderCatalog,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderLaunch,
  type ProviderPersistence,
} from "@getpaseo/plugin/server/provider";
import { createAntigravityProvider } from "./provider.js";
import { buildModels, parseModels, resolveSelection } from "./internal/catalog.js";
import { denialOf } from "./internal/timeline.js";

const fake = fileURLToPath(new URL("../test/agy.mjs", import.meta.url));
const provider = createAntigravityProvider({ id: "antigravity-local-cli", label: "Antigravity Local (CLI)" });
const temporary: string[] = [];
const connections: ProviderConnection[] = [];

afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
  await Promise.all(temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

interface OpenOptions {
  model?: string;
  thinkingOption?: string;
  mode?: string;
  persistence?: ProviderPersistence;
}

async function harness(env: Record<string, string> = {}) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "antigravity-local-test-"));
  temporary.push(cwd);
  const log = path.join(cwd, "argv.ndjson");
  const launch: ProviderLaunch = { command: process.execPath, args: [fake], env: { AGY_TEST_LOG: log, ...env } };
  const connection = await provider.connect({ versions: [1], capabilities: PROVIDER_CAPABILITIES, launch });
  connections.push(connection);
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => {
    ProviderEventSchema.parse(event);
    events.push(event);
  });
  async function wait(predicate: (event: ProviderEvent) => boolean) {
    await expect.poll(() => events.some(predicate), { timeout: 8000, interval: 10 }).toBe(true);
    return events.find(predicate) as ProviderEvent;
  }
  async function request(input: ProviderInput) {
    await connection.send(input);
    if (!("requestId" in input)) return undefined;
    return wait(
      (event) =>
        "requestId" in event &&
        event.requestId === input.requestId &&
        ["request.completed", "request.failed", "session.ready", "catalog"].includes(event.type),
    );
  }
  async function open(options: OpenOptions = {}) {
    return request({
      type: "session.open",
      requestId: `open-${events.length}`,
      sessionId: "s",
      persistence: options.persistence,
      history: "replay",
      config: {
        cwd,
        env: { AGY_SESSION_VALUE: "overlay" },
        settings: {},
        mcpServers: {},
        persist: true,
        model: options.model,
        thinkingOption: options.thinkingOption,
        mode: options.mode,
      },
    });
  }
  async function send(input: Extract<ProviderInput, { type: "session.prompt" }>["prompt"]["input"]) {
    const clientMessageId = `prompt-${events.length}`;
    await connection.send({
      type: "session.prompt",
      sessionId: "s",
      prompt: { clientMessageId, delivery: "auto", input },
    });
    const accepted = (await wait(
      (event) => event.type === "session.prompt_result" && event.clientMessageId === clientMessageId,
    )) as Extract<ProviderEvent, { type: "session.prompt_result" }>;
    if (accepted.result.type !== "turn") return accepted;
    const turnId = accepted.result.turnId;
    return wait(
      (event) => event.type === "session.turn" && event.turnId === turnId && event.state !== "started",
    );
  }
  const prompt = (text: string) => send({ type: "message", content: [{ type: "text", text }] });
  async function argv(): Promise<string[][]> {
    const lines = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    return lines.filter((line) => line.args && !line.args.includes("-p") && !line.args.includes("models") && !line.args.includes("--version")).map((line) => line.args);
  }
  async function signals(): Promise<string[]> {
    const lines = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    return lines.filter((line) => line.signal).map((line) => line.signal);
  }
  const of = <T extends ProviderEvent["type"]>(type: T) =>
    events.filter((event): event is Extract<ProviderEvent, { type: T }> => event.type === type);
  return { cwd, events, connection, request, open, prompt, send, argv, signals, of, wait };
}

function settingsOf(args: string[]) {
  const index = args.indexOf("--settings");
  return index < 0 ? undefined : JSON.parse(args[index + 1]);
}

describe("catalog", () => {
  it("groups effort-suffixed slugs into one model with discovered per-model thinking options", async () => {
    const h = await harness();
    const event = (await h.request({ type: "catalog", requestId: "c" })) as Extract<ProviderEvent, { type: "catalog" }>;
    const catalog = event.catalog;
    const argon = catalog.models.find((model) => model.id === "gemini-4-argon");
    expect(argon?.label).toBe("Gemini 4 Argon");
    expect(argon?.thinkingOptions?.map((option) => [option.id, option.metadata?.slug])).toEqual([
      ["low", "gemini-4-argon-low"],
      ["medium", "gemini-4-argon-medium"],
      ["high", "gemini-4-argon-high"],
    ]);
    expect(argon?.defaultThinkingOptionId).toBe("medium");
    expect(argon?.aliases).toContain("gemini-4-argon-high");
    const oss = catalog.models.find((model) => model.id === "gpt-oss-120b-medium");
    expect(oss?.thinkingOptions).toBeUndefined();
    expect(catalog.models.map((model) => model.id)).toEqual(["gemini-4-argon", "gemini-3.8-flash", "gpt-oss-120b-medium"]);
    expect(catalog.modes.map((mode) => mode.id)).toEqual(["read-only", "workspace-edits", "full-access"]);
    expect(catalog.defaultMode).toBe("workspace-edits");
  });

  it("keeps listed slugs when the /effort probe fails, without inventing levels", () => {
    const listed = parseModels("a-x-low\tA X (Low)\na-x-high\tA X (High)\nsolo\tSolo\n");
    const models = buildModels(listed, new Map([["a-x", null]]));
    expect(models[0].thinkingOptions?.map((option) => option.id)).toEqual(["low", "high"]);
    expect(models[0].metadata?.effortSource).toBe("agy models slugs");
    expect(models[1]).toMatchObject({ id: "solo", label: "Solo" });
  });

  it("rejects unsupported combinations instead of substituting", () => {
    const listed = parseModels("m-low\tM (Low)\nm-high\tM (High)\none-medium\tOne (Medium)\n");
    const catalog: ProviderCatalog = { models: buildModels(listed, new Map()), modes: [] };
    expect(resolveSelection({ model: "m", thinkingOption: "high" }, catalog)).toEqual({ slug: "m-high", effort: "high" });
    expect(resolveSelection({ model: "m-high" }, catalog)).toEqual({ slug: "m-high", effort: "high" });
    expect(() => resolveSelection({ model: "m", thinkingOption: "xhigh" }, catalog)).toThrow(/no "xhigh"/);
    expect(() => resolveSelection({ model: "m-high", thinkingOption: "low" }, catalog)).toThrow(/conflicts/);
    expect(() => resolveSelection({ model: "one-medium", thinkingOption: "high" }, catalog)).toThrow(/no selectable/);
    expect(() => resolveSelection({ model: "missing" }, catalog)).toThrow(/Unknown Antigravity model/);
  });
});

describe("launch", () => {
  it("launches the exact slug with --effort and workspace-edits rules by default", async () => {
    const h = await harness();
    await h.open({ model: "gemini-4-argon", thinkingOption: "high" });
    const [args] = await h.argv();
    expect(args).toEqual(expect.arrayContaining(["--model", "gemini-4-argon-high", "--effort", "high", "--mode", "accept-edits"]));
    expect(args).not.toContain("--dangerously-skip-permissions");
    const settings = settingsOf(args);
    expect(settings.toolPermission).toBe("request-review");
    expect(settings.allowNonWorkspaceAccess).toBe(false);
    expect(settings.permissions.deny).toEqual(["command(*)", "mcp(*)", "execute_url(*)"]);
    expect(settings.permissions.allow[0]).toMatch(/^read_file\(.+paseo-antigravity-images-/);
    const config = h.of("session.config").at(-1)?.config;
    expect(config).toMatchObject({ model: "gemini-4-argon", thinkingOption: "high", mode: "workspace-edits" });
    expect(config?.thinkingOptions.map((option) => option.id)).toEqual(["low", "medium", "high"]);
    expect(h.of("session.notice").some((event) => event.notice.title === "Antigravity can edit the workspace")).toBe(true);
  });

  it("denies writes in read-only and only skips permissions in full-access", async () => {
    const readOnly = await harness();
    await readOnly.open({ mode: "read-only" });
    const [roArgs] = await readOnly.argv();
    expect(settingsOf(roArgs).permissions.deny).toEqual(["write_file(*)", "command(*)", "mcp(*)", "execute_url(*)"]);
    expect(roArgs).not.toContain("--mode");
    const full = await harness();
    await full.open({ mode: "full-access" });
    const [fullArgs] = await full.argv();
    expect(fullArgs).toContain("--dangerously-skip-permissions");
    expect(fullArgs).not.toContain("--settings");
    expect(full.of("session.notice").at(-1)?.notice.severity).toBe("warning");
  });

  it("fails the open when Antigravity reports a different model or permission mode", async () => {
    const model = await harness({ AGY_TEST_INIT_MODEL: "gemini-3.8-flash-low" });
    const failed = (await model.open({ model: "gemini-4-argon", thinkingOption: "low" })) as Extract<ProviderEvent, { type: "request.failed" }>;
    expect(failed.type).toBe("request.failed");
    expect(failed.error.code).toBe("MODEL_MISMATCH");
    const mode = await harness({ AGY_TEST_PERMISSION_MODE: "always-proceed" });
    const modeFailed = (await mode.open({ mode: "read-only" })) as Extract<ProviderEvent, { type: "request.failed" }>;
    expect(modeFailed.error.code).toBe("MODE_MISMATCH");
  });

  it("rejects an unknown thinking level before launching", async () => {
    const h = await harness();
    const failed = (await h.open({ model: "gemini-4-argon", thinkingOption: "max" })) as Extract<ProviderEvent, { type: "request.failed" }>;
    expect(failed.error.code).toBe("INVALID_THINKING");
    expect(await h.argv()).toEqual([]);
  });
});

describe("denials", () => {
  it("parses both native refusal messages", () => {
    const base = { conversation_id: "c", step_index: 1, state: "ERROR", step_type: "tool", text_delta: "", tool_name: "write_file", subagent_info: null, usage: null };
    expect(
      denialOf({ ...base, tool_info: { name: "run_command", parameters: {}, output: "", error: { type: "TOOL_ERROR", message: 'permission check failed for unsandboxed "printf X > a": Permission denied for unsandboxed(printf X > a). Matches user-configured deny rule.' } } }),
    ).toEqual(expect.objectContaining({ kind: "rule", resource: "unsandboxed(printf X > a)" }));
    expect(
      denialOf({ ...base, tool_info: { name: "write_file", parameters: {}, output: "", error: { type: "TOOL_ERROR", message: "permission check failed for write_file \"/o\": user denied permission for write_file(/o)\nDo not" } } }),
    ).toEqual(expect.objectContaining({ kind: "approval", resource: "write_file(/o)" }));
  });

  it("keeps steps completed when no approval was refused", async () => {
    const h = await harness();
    await h.open({ mode: "read-only" });
    await h.prompt("DENY_RULE");
    await h.prompt("SUBAGENTS");
    const agents = h.of("timeline.item").map((event) => event.item).filter((item) => item.type === "tool_call" && item.detail.type === "sub_agent");
    expect(agents.every((item) => item.type === "tool_call" && item.status === "completed")).toBe(true);
  });

  it("shows deny-rule hits that result.denied_actions omits", async () => {
    const h = await harness();
    await h.open({ mode: "read-only" });
    const turn = await h.prompt("DENY_RULE");
    expect(turn).toMatchObject({ state: "completed" });
    const notice = h.of("session.notice").find((event) => event.notice.id.endsWith(":denied:1"));
    expect(notice?.notice.title).toBe("Denied by read-only rules: write_file(/ws/out.txt)");
    expect(h.of("timeline.item").some((event) => event.item.type === "notification" && event.item.message.includes("write_file(/ws/out.txt)"))).toBe(true);
  });

  it("shows later DONE steps after a refusal as failed, never completed", async () => {
    const h = await harness();
    await h.open();
    await h.prompt("SOFT_DENY");
    const summary = h.of("session.notice").find((event) => event.notice.id.endsWith(":denied"));
    expect(summary?.notice.title).toBe("Action refused");
    expect(summary?.notice.description).toContain("approval headless mode cannot ask for");
    const stderr = await h.wait((event) => event.type === "session.notice" && event.notice.id.includes(":stderr:"));
    expect(stderr.type === "session.notice" && stderr.notice.description).toContain("headless mode cannot prompt");
    const items = h.of("timeline.item").map((event) => event.item);
    expect(items.some((item) => item.type === "notification" && item.id.endsWith(":ended-early"))).toBe(true);
    const shellCards = items.filter((item) => item.type === "tool_call" && item.name === "run_command");
    expect(shellCards.length).toBeGreaterThan(0);
    expect(shellCards.map((item) => item.type === "tool_call" && item.status)).toEqual(["running", "failed"]);
    expect(shellCards.at(-1)).toMatchObject({ metadata: { unverified: true }, error: expect.stringContaining("Not confirmed") });
    // Recorded order: refused write, then the shell step, then the warnings.
    const refusedWrite = items.findIndex((item) => item.type === "tool_call" && item.name === "write_file" && item.status === "failed");
    const shellIndex = items.findIndex((item) => item.type === "tool_call" && item.name === "run_command");
    expect(refusedWrite).toBeGreaterThanOrEqual(0);
    expect(refusedWrite).toBeLessThan(shellIndex);
    const refusal = h.of("session.notice").find((event) => event.notice.id.endsWith(":denied:1"));
    expect(refusal?.notice.title).toBe("Refused, needs approval Antigravity cannot ask for: write_file(/outside.txt)");
    const unconfirmed = items.find((item) => item.type === "notification" && item.id.endsWith(":unconfirmed"));
    expect(unconfirmed).toMatchObject({ level: "warning", message: expect.stringContaining("may not have run") });
    expect(items.some((item) => item.type === "tool_call" && item.status === "completed" && item.name === "run_command")).toBe(false);
  });
});

describe("session lifecycle", () => {
  it("respawns an idle session on the same conversation when thinking or model changes", async () => {
    const h = await harness();
    await h.open({ model: "gemini-4-argon", thinkingOption: "high" });
    await h.prompt("hello");
    await h.request({ type: "session.configure", requestId: "cfg", sessionId: "s", changes: { thinkingOption: "low" } });
    expect(h.of("session.config").at(-1)?.config).toMatchObject({ model: "gemini-4-argon", thinkingOption: "low" });
    await h.prompt("again");
    await h.request({ type: "session.configure", requestId: "cfg2", sessionId: "s", changes: { model: "gpt-oss-120b-medium" } });
    expect(h.of("session.config").at(-1)?.config).toMatchObject({ model: "gpt-oss-120b-medium", thinkingOption: undefined });
    await h.prompt("third");
    const launches = await h.argv();
    expect(launches).toHaveLength(3);
    expect(launches[1]).toEqual(expect.arrayContaining(["--model", "gemini-4-argon-low", "--effort", "low", "--conversation", "9d33f8bf-c34e-49da-8c22-1b214eda65d3"]));
    expect(launches[2]).toEqual(expect.arrayContaining(["--model", "gpt-oss-120b-medium"]));
    expect(launches[2]).not.toContain("--effort");
  });

  it("restores a persisted conversation with the saved model and thinking level", async () => {
    const h = await harness();
    await h.open({
      model: "gemini-3.8-flash",
      thinkingOption: "low",
      mode: "read-only",
      persistence: { version: 1, data: { conversationId: "c-restored" } },
    });
    const [args] = await h.argv();
    expect(args).toEqual(expect.arrayContaining(["--conversation", "c-restored", "--model", "gemini-3.8-flash-low", "--effort", "low"]));
    expect(h.of("session.persistence").at(-1)?.persistence).toEqual({ version: 1, data: { conversationId: "c-restored" } });
  });

  it("cancels a running turn with SIGINT", async () => {
    const h = await harness();
    await h.open();
    const clientMessageId = "hang";
    await h.connection.send({ type: "session.prompt", sessionId: "s", prompt: { clientMessageId, delivery: "auto", input: { type: "message", content: [{ type: "text", text: "HANG" }] } } });
    await h.wait((event) => event.type === "timeline.item" && event.item.type === "assistant_message" && event.item.text === "work");
    await h.request({ type: "session.interrupt", requestId: "int", sessionId: "s" });
    await h.wait((event) => event.type === "session.turn" && event.state === "canceled");
    expect(await h.signals()).toContain("SIGINT");
  });

  it("renders one card per subagent and an honest notice for skipped questions", async () => {
    const h = await harness();
    await h.open();
    await h.prompt("SUBAGENTS");
    await h.prompt("QUESTION");
    const items = h.of("timeline.item").map((event) => event.item);
    const agents = items.filter((item) => item.type === "tool_call" && item.detail.type === "sub_agent");
    expect(agents.map((item) => item.type === "tool_call" && item.detail.type === "sub_agent" && item.detail.subAgentType)).toEqual(["a", "b"]);
    expect(items.some((item) => item.type === "notification" && item.message.includes("cannot show questions"))).toBe(true);
    expect(h.of("session.permission")).toEqual([]);
  });

  it("answers read-only native commands without starting the stream session", async () => {
    const h = await harness();
    await h.open({ mode: "read-only" });
    const usage = await h.send({ type: "command", name: "usage", arguments: "" });
    expect(usage).toMatchObject({ state: "completed" });
    const text = h.of("timeline.item").map((event) => event.item).find((item) => item.type === "assistant_message" && item.text.includes("Weekly Limit"));
    expect(text).toBeDefined();
    const permissions = await h.send({ type: "command", name: "permissions", arguments: "" });
    expect(permissions).toMatchObject({ state: "completed" });
    expect(JSON.stringify(h.of("timeline.item").at(-1)?.item)).toContain("write_file(*)");
    const failed = await h.send({ type: "command", name: "model", arguments: "gemini" });
    expect(failed).toMatchObject({ state: "failed" });
    expect(h.of("session.commands")[0].commands.map((command) => command.name)).toContain("usage");
  });
});

describe("events", () => {
  it("opens before publishing config and shows the model agy picked when none was selected", async () => {
    const h = await harness();
    await h.open();
    const types = h.events.map((event) => event.type);
    expect(types.indexOf("session.opened")).toBeLessThan(types.indexOf("session.config"));
    expect(h.of("session.config").at(-1)?.config).toMatchObject({ model: "gemini-4-argon", thinkingOption: "medium" });
  });
});

describe("status", () => {
  it("requires agy 1.4.12 or later", async () => {
    const launch = (version: string): ProviderLaunch => ({ command: process.execPath, args: [fake], env: { AGY_TEST_VERSION: version } });
    expect(await provider.status?.({ launch: launch("1.4.11") })).toMatchObject({ available: false });
    expect(await provider.status?.({ launch: launch("1.4.12") })).toEqual({ available: true });
  });
});
