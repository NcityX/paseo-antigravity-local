import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { checkBootstrap } from "./acp-provider.js";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  PROVIDER_CAPABILITIES,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
} from "@getpaseo/plugin/server/provider";
import { runAcpProvider, type AcpToolCallSnapshot } from "@getpaseo/plugin/server/acp";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { acpStatus, annotateModes, createAntigravityAcpProvider, nativeEditCard, selectedAuthType, withoutDuplicateMode } from "./acp-provider.js";

const fake = fileURLToPath(new URL("../test/acp-agent.mjs", import.meta.url));
const temporary: string[] = [];
const connections: ProviderConnection[] = [];

afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
  await Promise.all(temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function directory() {
  const created = await mkdtemp(path.join(os.tmpdir(), "antigravity-acp-test-"));
  temporary.push(created);
  return created;
}

describe("sign-in status", () => {
  it("reports the separate ACP sign-in until auth.type is selected", async () => {
    const home = await directory();
    const settings = path.join(home, "antigravity-acp", "settings.json");
    const server = path.join(home, "agy_acp_server.par");
    await writeFile(server, "");
    expect(acpStatus(path.join(home, "missing"), settings)).toMatchObject({ available: false, diagnostic: expect.stringContaining("not installed") });
    expect(acpStatus(server, settings)).toMatchObject({ available: false, diagnostic: expect.stringContaining("tools/acp-login.mjs") });
    await mkdir(path.dirname(settings), { recursive: true });
    await writeFile(settings, '{\n  // hjson comment\n  auth: { type: "oauth-personal" }\n}\n');
    expect(selectedAuthType(settings)).toBe("oauth-personal");
    expect(acpStatus(server, settings)).toEqual({ available: true });
  });

  it("hides only a setting that duplicates the mode list", () => {
    const modes = [{ id: "default", label: "Default" }, { id: "yolo", label: "YOLO" }];
    const duplicate = { type: "select" as const, id: "mode", label: "Mode", value: "default", options: [{ label: "Default", value: "default" }, { label: "YOLO", value: "yolo" }] };
    const other = { type: "select" as const, id: "verbosity", label: "Verbosity", value: "low", options: [{ label: "Low", value: "low" }] };
    const config = { mode: "default", models: [], modes, thinkingOptions: [], settings: [duplicate, other] };
    expect(withoutDuplicateMode(config).settings).toEqual([other]);
    expect(withoutDuplicateMode({ ...config, modes: [] }).settings).toEqual([duplicate, other]);
  });

  it("tiers only the modes the server names", () => {
    const catalog = annotateModes({
      models: [],
      modes: [
        { id: "default", label: "Default" },
        { id: "yolo", label: "YOLO" },
        { id: "custom", label: "Custom" },
      ],
    });
    expect(catalog.modes).toEqual([
      { id: "default", label: "Default", colorTier: "safe", icon: "Shield" },
      { id: "yolo", label: "YOLO", colorTier: "dangerous", icon: "ShieldOff", isUnattended: true },
      { id: "custom", label: "Custom" },
    ]);
  });
});

describe("synthetic ACP session", () => {
  it("maps configOptions, mode tiers, permission cards and thoughts through the SDK runtime", async () => {
    const cwd = await directory();
    const log = path.join(cwd, "acp.ndjson");
    const provider = createAntigravityAcpProvider();
    const connection = await provider.connect({
      versions: [1],
      capabilities: PROVIDER_CAPABILITIES,
      launch: { command: process.execPath, args: [fake], env: { ACP_TEST_LOG: log } },
    });
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const wait = async (predicate: (event: ProviderEvent) => boolean) => {
      await expect.poll(() => events.some(predicate), { timeout: 8000, interval: 10 }).toBe(true);
      return events.find(predicate) as ProviderEvent;
    };
    const send = (input: ProviderInput) => connection.send(input);

    await send({ type: "catalog", requestId: "c", cwd });
    const catalog = (await wait((event) => event.type === "catalog" || event.type === "request.failed")) as Extract<ProviderEvent, { type: "catalog" }>;
    expect(catalog.type).toBe("catalog");
    expect(catalog.catalog.modes.find((mode) => mode.id === "yolo")).toMatchObject({ colorTier: "dangerous", isUnattended: true });
    expect(catalog.catalog.models.map((model) => model.id)).toEqual(["gemini-3.8-flash", "gemini-4-argon"]);
    const thinking = catalog.catalog.thinkingOptions ?? catalog.catalog.models[0].thinkingOptions ?? [];
    expect(thinking.map((option) => option.id)).toEqual(["low", "medium", "high"]);

    await send({
      type: "session.open",
      requestId: "open",
      sessionId: "s",
      history: "replay",
      config: { cwd, env: {}, settings: {}, mcpServers: {}, persist: false, mode: "default" },
    });
    await wait((event) => event.type === "session.ready" || event.type === "request.failed");
    expect(events.some((event) => event.type === "request.failed")).toBe(false);

    await send({ type: "session.configure", requestId: "cfg", sessionId: "s", changes: { thinkingOption: "low" } });
    await wait((event) => "requestId" in event && event.requestId === "cfg");

    await send({ type: "session.prompt", sessionId: "s", prompt: { clientMessageId: "p", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "run it" }] } } });
    const permission = (await wait((event) => event.type === "session.permission")) as Extract<ProviderEvent, { type: "session.permission" }>;
    expect(permission.request.kind).toBe("tool");
    await send({ type: "session.permission", sessionId: "s", permissionId: permission.request.id, response: { behavior: "deny", message: "no" } });
    await wait((event) => event.type === "session.turn" && event.state === "completed");

    // The duplicated `mode` config option is not offered as a separate, stale setting.
    const configs = events.flatMap((event) => (event.type === "session.config" ? [event.config] : []));
    expect(configs.length).toBeGreaterThan(0);
    expect(configs.every((config) => !config.settings.some((setting) => setting.id === "mode"))).toBe(true);
    expect(configs.at(-1)).toMatchObject({ mode: "default", thinkingOption: "low" });

    await send({ type: "session.prompt", sessionId: "s", prompt: { clientMessageId: "q", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "QUESTION" }] } } });
    const question = (await wait((event) => event.type === "session.permission" && event.request.id !== permission.request.id)) as Extract<ProviderEvent, { type: "session.permission" }>;
    expect(question.request).toMatchObject({ title: "Pick a color" });
    expect(question.request.actions?.map((action) => action.label)).toEqual(["Red", "Blue"]);
    await send({ type: "session.permission", sessionId: "s", permissionId: question.request.id, response: { behavior: "allow", selectedActionId: "2" } });
    await wait((event) => event.type === "timeline.item" && event.item.type === "assistant_message" && event.item.text.includes("Blue"));

    const items = events.flatMap((event) => (event.type === "timeline.item" ? [event.item] : []));
    expect(items.some((item) => item.type === "reasoning" && item.text.includes("Considering"))).toBe(true);
    expect(items.some((item) => item.type === "assistant_message" && item.text.includes("skipped it"))).toBe(true);
    const calls = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(calls.find((call) => call.method === "session/set_config_option" && call.params.configId === "thinking_level")?.params.value).toBe("low");
    expect(calls.find((call) => call.permissionOutcome)?.permissionOutcome).toMatchObject({ outcome: "selected", optionId: "reject_once" });
    expect(calls.find((call) => call.questionOutcome)?.questionOutcome).toMatchObject({ outcome: "selected", optionId: "2" });
    // Closing the connection stops every server process the connector started.
    const pids = [...new Set(calls.map((call) => call.pid).filter(Boolean))] as number[];
    await connection.close();
    connections.splice(connections.indexOf(connection), 1);
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await expect.poll(() => pids.filter(alive), { timeout: 5000, interval: 50 }).toEqual([]);
  });
});

describe("native create_file cards", () => {
  async function createTurn(provider: ProviderRegistration) {
    const cwd = await directory();
    const connection = await provider.connect({
      versions: [1],
      capabilities: PROVIDER_CAPABILITIES,
      launch: { command: process.execPath, args: [fake], env: {} },
    });
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const wait = async (predicate: (event: ProviderEvent) => boolean) => {
      await expect.poll(() => events.some(predicate), { timeout: 8000, interval: 10 }).toBe(true);
      return events.find(predicate) as ProviderEvent;
    };
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "s",
      history: "replay",
      config: { cwd, env: {}, settings: {}, mcpServers: {}, persist: false, mode: "default" },
    });
    await wait((event) => event.type === "session.ready");
    await connection.send({ type: "session.prompt", sessionId: "s", prompt: { clientMessageId: "p", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "CREATE" }] } } });
    const permission = (await wait((event) => event.type === "session.permission")) as Extract<ProviderEvent, { type: "session.permission" }>;
    await connection.send({ type: "session.permission", sessionId: "s", permissionId: permission.request.id, response: { behavior: "allow", selectedActionId: "allow" } });
    await wait((event) => event.type === "session.turn" && event.state === "completed");
    const cards = new Map<string, Extract<ProviderEvent, { type: "timeline.item" }>["item"]>();
    for (const event of events) if (event.type === "timeline.item" && event.item.type === "tool_call") cards.set(event.item.id, event.item);
    return { permission, request: cards.get("c71c6b4cb4c1458e80407e58da134526"), write: cards.get("acp-1:2") };
  }

  it("reproduces the SDK's empty edit cards without the adapter", async () => {
    const { request, write } = await createTurn(runAcpProvider({ id: "raw", label: "raw", command: [fake] }));
    expect(request).toMatchObject({ status: "failed", detail: { type: "edit", filePath: "/ws/notes.txt" } });
    expect(write).toMatchObject({ status: "completed", detail: { type: "edit", filePath: "/ws/notes.txt" } });
    for (const card of [request, write]) expect(card && "detail" in card && card.detail.type === "edit" && card.detail.newString).toBeUndefined();
  });

  it("shows the request's own bytes and keeps the path-only write generic", async () => {
    const { permission, request, write } = await createTurn(createAntigravityAcpProvider());
    // The request keeps its native status and error; only its own rawInput fills the diff.
    expect(request).toMatchObject({
      status: "failed",
      error: "Tool call was approved but never executed.",
      detail: { type: "edit", filePath: "/ws/notes.txt", newString: "PLAN_OK" },
    });
    expect(request && "detail" in request && request.detail.type === "edit" && request.detail.oldString).toBeUndefined();
    // The completed write has only a path: a generic card with the native input and output, no empty diff.
    expect(write).toMatchObject({ status: "completed", detail: { type: "unknown", input: { file_path: "/ws/notes.txt" }, output: "Create notes.txt" } });
    expect(permission.request.input).toEqual({ CodeContent: "PLAN_OK", Description: "Create notes.txt containing PLAN_OK in the workspace", Overwrite: true, TargetFile: "/ws/notes.txt" });
  });

  it("leaves other tool shapes untouched", () => {
    const base = { id: "t", title: "t", status: "completed" as const, output: null, locations: [] };
    const shapes: AcpToolCallSnapshot[] = [
      { ...base, kind: "edit", input: { file_path: "/a", old_string: "x", new_string: "y" } },
      { ...base, kind: "edit", input: { TargetFile: "/a" } },
      { ...base, kind: "execute", input: { file_path: "/a" } },
      { ...base, kind: "edit", input: null },
    ];
    for (const shape of shapes) expect(nativeEditCard(shape)).toBe(shape);
  });
});

describe("session isolation", () => {
  it("keeps each session's env and cwd on the SDK's own transport", async () => {
    const [first, second] = [await directory(), await directory()];
    const log = path.join(first, "acp.ndjson");
    const connection = await createAntigravityAcpProvider().connect({
      versions: [1],
      capabilities: PROVIDER_CAPABILITIES,
      launch: { command: process.execPath, args: [fake], env: { ACP_TEST_LOG: log } },
    });
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const open = (sessionId: string, cwd: string, mark: string) =>
      connection.send({
        type: "session.open",
        requestId: `open-${sessionId}`,
        sessionId,
        history: "replay",
        config: {
          cwd,
          env: { ACP_TEST_MARK: mark },
          settings: {},
          mcpServers: { dummy: { type: "stdio", command: "/bin/echo", args: [mark], env: { MARK: mark } } },
          persist: false,
          mode: "default",
        },
      });
    await Promise.all([open("a", first, "mark-a"), open("b", second, "mark-b")]);
    await expect
      .poll(() => events.filter((event) => event.type === "session.ready").length, { timeout: 8000, interval: 10 })
      .toBe(2);
    const calls = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    const created = calls.filter((call) => call.method === "session/new");
    expect(created.map((call) => [call.params.cwd, call.mark]).sort()).toEqual([[first, "mark-a"], [second, "mark-b"]].sort());
    // Paseo MCP config reaches session/new in the stdio shape the live server accepted.
    for (const call of created)
      expect(call.params.mcpServers).toEqual([{ name: "dummy", command: "/bin/echo", args: [call.mark], env: [{ name: "MARK", value: call.mark }] }]);
    const pidsByMark = new Map<string, Set<number>>();
    for (const call of calls.filter((entry) => entry.mark))
      pidsByMark.set(call.mark, (pidsByMark.get(call.mark) ?? new Set()).add(call.pid));
    const [pidsA, pidsB] = [pidsByMark.get("mark-a"), pidsByMark.get("mark-b")];
    expect(pidsA && pidsB && [...pidsA].some((pid) => pidsB.has(pid))).toBe(false);
    for (const config of events.flatMap((event) => (event.type === "session.config" ? [event.config] : [])))
      expect(config.settings.some((setting) => setting.id === "mode")).toBe(false);
  });
});

describe("bootstrap guard", () => {
  const KERNEL_SKILL = "---\nname: run-workflow\n---\nfake kernel skill\n";
  const skill = (cwd: string) => path.join(cwd, "skills", "system", "run-workflow", "SKILL.md");
  async function connect() {
    const log = path.join(await directory(), "acp.ndjson");
    const discovery: string[] = [];
    const provider = createAntigravityAcpProvider(undefined, {
      discoveryDirectory: async () => {
        const created = await directory();
        discovery.push(created);
        return created;
      },
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: PROVIDER_CAPABILITIES,
      launch: { command: process.execPath, args: [fake], env: { ACP_TEST_LOG: log } },
    });
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const settle = async (requestId: string) => {
      await expect
        .poll(() => events.some((event) => "requestId" in event && event.requestId === requestId && ["catalog", "request.failed", "session.ready"].includes(event.type)), { timeout: 8000, interval: 10 })
        .toBe(true);
      return events.find((event) => "requestId" in event && event.requestId === requestId && ["catalog", "request.failed", "session.ready"].includes(event.type)) as ProviderEvent;
    };
    const open = async (cwd: string, sessionId: string) => {
      await connection.send({ type: "session.open", requestId: `open-${sessionId}`, sessionId, history: "replay", config: { cwd, env: {}, settings: {}, mcpServers: {}, persist: false } });
      return settle(`open-${sessionId}`);
    };
    const calls = async () => (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    return { connection, events, settle, open, calls, discovery };
  }

  it("discovers the catalog in a private temp directory and leaves the caller's project untouched", async () => {
    const project = await directory();
    await writeFile(path.join(project, "README.md"), "owner\n");
    const h = await connect();
    await h.connection.send({ type: "catalog", requestId: "c", cwd: project });
    const catalog = (await h.settle("c")) as Extract<ProviderEvent, { type: "catalog" }>;
    expect(catalog.type).toBe("catalog");
    expect(catalog.catalog.models.map((model) => model.id)).toEqual(["gemini-3.8-flash", "gemini-4-argon"]);
    expect(await readdir(project)).toEqual(["README.md"]);
    const created = (await h.calls()).filter((call) => call.method === "session/new");
    expect(created.map((call) => call.params.cwd)).toEqual(h.discovery);
    await expect.poll(() => h.discovery.every((entry) => !existsSync(entry)), { timeout: 3000 }).toBe(true);
    await h.connection.send({ type: "catalog", requestId: "g" });
    expect((await h.settle("g")).type).toBe("catalog");
  });

  it("opens fresh workspaces, notes the added skill and clarifies /plan", async () => {
    const workspace = await directory();
    const h = await connect();
    expect((await h.open(workspace, "fresh")).type).toBe("session.ready");
    expect(await readFile(skill(workspace), "utf8")).toBe(KERNEL_SKILL);
    expect(h.events.some((event) => event.type === "session.notice" && event.notice.id === "fresh:bootstrap")).toBe(true);
    await expect.poll(() => h.events.some((event) => event.type === "session.commands"), { timeout: 3000 }).toBe(true);
    const commands = h.events.flatMap((event) => (event.type === "session.commands" ? event.commands : []));
    expect(commands.find((command) => command.name === "plan")?.description).toContain("no separate plan to approve");
    expect(commands.find((command) => command.name === "usage")?.description).toBe("Show usage");
  });

  it("refuses to open where the bootstrap would overwrite or delete owner files", async () => {
    const h = await connect();
    const owner = await directory();
    await mkdir(path.dirname(skill(owner)), { recursive: true });
    await writeFile(skill(owner), "OWNER\n");
    const failed = (await h.open(owner, "owner")) as Extract<ProviderEvent, { type: "request.failed" }>;
    expect(failed).toMatchObject({ type: "request.failed", error: { code: "BOOTSTRAP_COLLISION" } });
    expect(await readFile(skill(owner), "utf8")).toBe("OWNER\n");

    const sibling = await directory();
    await mkdir(path.dirname(skill(sibling)), { recursive: true });
    await writeFile(skill(sibling), KERNEL_SKILL);
    await writeFile(path.join(path.dirname(skill(sibling)), "NOTES.md"), "owner notes\n");
    expect((await h.open(sibling, "sibling")).type).toBe("request.failed");
    expect(await readFile(path.join(path.dirname(skill(sibling)), "NOTES.md"), "utf8")).toBe("owner notes\n");

    const outside = await directory();
    const linked = await directory();
    await symlink(outside, path.join(linked, "skills"));
    const escaped = (await h.open(linked, "linked")) as Extract<ProviderEvent, { type: "request.failed" }>;
    expect(escaped.error.message).toContain("symlink");
    expect(await readdir(outside)).toEqual([]);

    const created = (await h.calls()).filter((call) => call.method === "session/new").map((call) => call.params.cwd);
    expect(created).not.toContain(owner);
    expect(created).not.toContain(sibling);
    expect(created).not.toContain(linked);
  });

  it("refuses an existing run-workflow/ with owner files but no SKILL.md", async () => {
    const h = await connect();
    const workspace = await directory();
    const owned = path.join(workspace, "skills", "system", "run-workflow", "OWNER.md");
    await mkdir(path.dirname(owned), { recursive: true });
    await writeFile(owned, "owner bytes\n");
    const failed = (await h.open(workspace, "nofile")) as Extract<ProviderEvent, { type: "request.failed" }>;
    expect(failed).toMatchObject({ type: "request.failed", error: { code: "BOOTSTRAP_COLLISION" } });
    expect(await readFile(owned, "utf8")).toBe("owner bytes\n");
    expect(existsSync(skill(workspace))).toBe(false);
    const created = (await h.calls()).filter((call) => call.method === "session/new").map((call) => call.params.cwd);
    expect(created).not.toContain(workspace);
  });

  it("accepts absent and empty run-workflow/ and fails closed on unreadable paths", async () => {
    const absent = await directory();
    expect(await checkBootstrap(absent, null)).toEqual({ ok: true, existing: "absent" });
    const partial = await directory();
    await mkdir(path.join(partial, "skills", "system"), { recursive: true });
    expect(await checkBootstrap(partial, null)).toEqual({ ok: true, existing: "absent" });
    const empty = await directory();
    await mkdir(path.dirname(skill(empty)), { recursive: true });
    expect(await checkBootstrap(empty, null)).toEqual({ ok: true, existing: "empty" });
    await writeFile(skill(empty), KERNEL_SKILL);
    expect(await checkBootstrap(empty, null)).toMatchObject({ ok: false, code: "needs-template" });
    expect(await checkBootstrap(empty, Buffer.from(KERNEL_SKILL))).toEqual({ ok: true, existing: "identical" });
    expect(await checkBootstrap(empty, Buffer.from("other template\n"))).toMatchObject({ ok: false, code: "occupied" });
    const linkedFile = await directory();
    await mkdir(path.dirname(skill(linkedFile)), { recursive: true });
    await symlink(skill(empty), skill(linkedFile));
    expect(await checkBootstrap(linkedFile, Buffer.from(KERNEL_SKILL))).toMatchObject({ ok: false, code: "symlink" });
    const locked = await directory();
    const lockedDir = path.dirname(skill(locked));
    await mkdir(lockedDir, { recursive: true });
    await writeFile(path.join(lockedDir, "OWNER.md"), "owner\n");
    await chmod(lockedDir, 0o000);
    try {
      expect(await checkBootstrap(locked, Buffer.from(KERNEL_SKILL))).toMatchObject({ ok: false, code: "unreadable" });
    } finally {
      await chmod(lockedDir, 0o700);
    }
  });

  it("reopens a workspace that holds only the kernel's identical skill", async () => {
    const h = await connect();
    const workspace = await directory();
    await mkdir(path.dirname(skill(workspace)), { recursive: true });
    await writeFile(skill(workspace), KERNEL_SKILL);
    expect((await h.open(workspace, "again")).type).toBe("session.ready");
    // The kernel bytes came from a hidden private discovery, not forwarded as a catalog event.
    expect(h.events.some((event) => event.type === "catalog")).toBe(false);
    expect(h.discovery).toHaveLength(1);
  });
});

describe("live probe permission policy", () => {
  it("approves only expected actions once and refuses unexpected commands", async () => {
    const { answerPermission } = await import("../test/live/permission-policy.mjs");
    const options = [
      { optionId: "allow_always", name: "Allow Always (risky)", kind: "allow_always" },
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ];
    const expected = { commands: ["ls -la /ws"], tools: ["dummy_echo_marker"], workspace: "/ws", answer: "Blue" };
    const run = (toolCall: Record<string, unknown>, opts = options) => answerPermission({ toolCall: { toolCallId: "t", ...toolCall }, options: opts }, expected);
    expect(run({ kind: "execute", title: "ls -la /ws" })).toEqual({ outcome: "selected", optionId: "allow" });
    expect(run({ kind: "execute", title: "ps aux | grep agy-probe || true" })).toEqual({ outcome: "selected", optionId: "deny" });
    expect(run({ kind: "edit", title: "Run create_file?", content: [{ type: "diff", path: "/ws/notes.txt" }] })).toEqual({ outcome: "selected", optionId: "allow" });
    expect(run({ kind: "edit", title: "Run create_file?", content: [{ type: "diff", path: "/etc/hosts" }] })).toEqual({ outcome: "selected", optionId: "deny" });
    expect(run({ kind: "other", title: "dummy_echo_marker" })).toEqual({ outcome: "selected", optionId: "allow" });
    expect(run({ kind: "other", title: "Run invoke_subagent?" })).toEqual({ outcome: "selected", optionId: "deny" });
    expect(run({ toolCallId: "interaction_1", title: "Pick" }, [{ optionId: "1", name: "Red", kind: "allow_once" }, { optionId: "2", name: "Blue", kind: "allow_once" }])).toEqual({ outcome: "selected", optionId: "2" });
    expect(run({ kind: "execute", title: "rm -rf /" }, [options[0]])).toEqual({ outcome: "cancelled" });
  });
});

describe("login helper --check", () => {
  const helper = fileURLToPath(new URL("../tools/acp-login.mjs", import.meta.url));
  async function check(auth: string | undefined, settings: string | null) {
    const home = await directory();
    const log = path.join(home, "acp.ndjson");
    if (settings !== null) {
      await mkdir(path.join(home, "antigravity-acp"), { recursive: true });
      await writeFile(path.join(home, "antigravity-acp", "settings.json"), settings);
    }
    await chmod(fake, 0o755);
    const started = Date.now();
    const result = await new Promise<{ code: number; output: string }>((resolve) => {
      execFile(
        process.execPath,
        [helper, "--check"],
        { env: { ...process.env, AGY_ACP_SERVER: fake, GEMINI_HOME: home, ACP_TEST_LOG: log, ...(auth ? { ACP_TEST_AUTH: auth } : {}) } },
        (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, output: stdout + stderr }),
      );
    });
    const calls = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    return { ...result, seconds: (Date.now() - started) / 1000, calls };
  }

  it("withholds credentials in server failures", async () => {
    const result = await check("sensitive", null);
    expect(result.code).toBe(3);
    expect(result.output).not.toContain("test-value");
  });

  it("never creates a settings file through a dangling symlink", async () => {
    const home = await directory();
    const target = path.join(home, "target");
    await mkdir(path.join(home, "antigravity-acp"));
    await symlink(target, path.join(home, "antigravity-acp", "settings.json"));
    await new Promise<void>(resolve => execFile(process.execPath, [helper], {
      env: { ...process.env, AGY_ACP_SERVER: fake, GEMINI_HOME: home, ACP_TEST_AUTH: "required", ACP_TEST_LOG: path.join(home, "log") },
    }, () => resolve()));
    expect(existsSync(target)).toBe(false);
  });

  it("reports a missing auth method without starting sign-in", async () => {
    const result = await check("required", null);
    expect(result.code).toBe(3);
    expect(result.output).toContain("Not signed in");
    expect(result.calls.some((call) => call.method === "authenticate")).toBe(false);
  });

  it("stops a server that starts a consent flow and never shows its link", async () => {
    const result = await check("onboard", '{ "auth": { "type": "oauth-personal" } }');
    expect(result.code).toBe(3);
    expect(result.output).toContain("credentials are missing");
    expect(result.output).not.toContain("accounts.google.com");
    expect(result.seconds).toBeLessThan(10);
    expect(result.calls.find((call) => "browser" in call)?.browser).toBe("/usr/bin/true");
  });

  it("reports signed in when a session can start", async () => {
    const result = await check(undefined, '{ "auth": { "type": "oauth-personal" } }');
    expect(result.code).toBe(0);
    expect(result.output).toContain("Signed in");
  });
});
