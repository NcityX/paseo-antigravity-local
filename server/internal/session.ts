// Derived from getpaseo/paseo plugins/antigravity-provider (Apache-2.0) at 8018231a.
// Local changes: independent model/thinking/mode selection resolved to an exact slug, launch
// verification of the model and permission mode Antigravity reports, per-mode notices, denial
// notices from deny-rule tool errors, result.denied_actions and stderr, early-end warnings,
// widened turn statuses, checkpoint usage, and read-only native commands.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type {
  ProviderCatalog,
  ProviderConfigChanges,
  ProviderEvent,
  ProviderPersistence,
  ProviderPrompt,
  ProviderSessionConfig,
  ProviderLaunch,
  ProviderTimelineItem,
  ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import { startDriver, selection, type Driver, type LaunchPlan } from "./process.js";
import { canonicalSelection, resolveSelection, thinkingOptionsFor, type Selection } from "./catalog.js";
import { NATIVE_COMMANDS, runNativeCommand } from "./commands.js";
import { DEFAULT_MODE, EXPECTED_PERMISSION_MODE, isModeId, modeNotice, type ModeId } from "./modes.js";
import { PromptFiles } from "./prompt.js";
import { denialOf, toolItems } from "./timeline.js";
import {
  AntigravityError,
  diagnostic,
  turnError,
  turnOutcome,
  type Frame,
  type Result,
  type Step,
} from "./wire.js";

const persistenceSchema = z
  .object({ version: z.literal(1), data: z.object({ conversationId: z.string().min(1) }).strict() })
  .strict();
type ToolItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;
interface Turn {
  id: string;
  text: Map<number, string>;
  usageSteps: Set<number>;
  tools: Map<string, ToolItem>;
  usage: Required<Pick<ProviderUsage, "inputTokens" | "outputTokens" | "cachedInputTokens">>;
  /** Step index of the first action headless mode refused for lack of approval. */
  refusedAt: number | null;
  deniedSteps: Set<number>;
  toolSteps: Map<string, number>;
  unconfirmed: Set<string>;
}
type State =
  | { type: "dormant" }
  | { type: "starting"; driver: Driver }
  | { type: "idle"; driver: Driver }
  | { type: "running"; driver: Driver; turn: Turn }
  | { type: "stopping"; driver: Driver }
  | { type: "closed" };
interface SessionOptions {
  id: string;
  config: ProviderSessionConfig;
  launch: ProviderLaunch;
  catalog(): ProviderCatalog;
  persistence?: ProviderPersistence;
  emit(event: ProviderEvent): void;
}

export class Session {
  private state: State = { type: "dormant" };
  private config: ProviderSessionConfig & { mode: ModeId };
  private selected: Selection | null;
  private reportedModel: string | null = null;
  private conversationId: string | null;
  private firstMessage: boolean;
  private readonly promptFiles = new PromptFiles();
  private readableDirectories: string[] = [];
  private readonly reportedDenials = new Map<string, number>();
  private opened = false;
  private lastTurnId: string | null = null;
  private stderrPartial = "";
  private stderrNotices = 0;

  constructor(private readonly options: SessionOptions) {
    const mode = options.config.mode ?? DEFAULT_MODE;
    if (!isModeId(mode))
      throw new AntigravityError(`Unknown Antigravity mode: ${mode}`, "INVALID_MODE");
    this.selected = resolveSelection({ ...options.config, mode }, options.catalog());
    this.config = { ...options.config, mode };
    this.conversationId = options.persistence
      ? persistenceSchema.parse(options.persistence).data.conversationId
      : null;
    this.firstMessage = this.conversationId === null;
  }

  async open(requestId: string, capabilities: readonly string[]): Promise<void> {
    await this.ensureDriver();
    this.emit({
      type: "session.opened",
      requestId,
      sessionId: this.options.id,
      capabilities,
      restoration: "core",
      persistence: this.config.persist ? this.persistence() : undefined,
      cwd: this.config.cwd,
      title: this.config.title,
    });
    this.opened = true;
    this.publishModeNotice();
    this.publishConfig();
    this.emit({ type: "session.commands", sessionId: this.options.id, commands: [...NATIVE_COMMANDS] });
    this.emit({ type: "session.ready", requestId, sessionId: this.options.id });
  }

  async prompt(prompt: ProviderPrompt): Promise<void> {
    if (this.state.type === "running")
      throw new AntigravityError(
        "Antigravity already has an active turn; wait for it to finish",
        "TURN_ACTIVE",
      );
    if (prompt.input.type === "command") {
      await this.command(prompt, prompt.input.name, prompt.input.arguments);
      return;
    }
    const { text, nativeText } = await this.promptFiles.encode(prompt);
    await this.ensureDriver();
    if (this.state.type !== "idle") throw new AntigravityError("Antigravity session is not ready");
    const driver = this.state.driver;
    const turn = newTurn();
    this.state = { type: "running", driver, turn };
    this.startTurn(prompt, turn, text);
    const driverText =
      this.firstMessage && this.config.systemPrompt
        ? `${this.config.systemPrompt}\n\n${nativeText}`
        : nativeText;
    try {
      await driver.prompt(driverText);
      this.firstMessage = false;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      this.failTurn(new AntigravityError(error.message));
      await driver.stop("interrupt");
    }
  }

  configure(changes: ProviderConfigChanges): void {
    if (changes.settings && Object.keys(changes.settings).length > 0)
      throw new AntigravityError("Antigravity has no configurable settings");
    const catalog = this.options.catalog();
    const mode = changes.mode === null ? DEFAULT_MODE : (changes.mode ?? this.config.mode);
    if (!isModeId(mode))
      throw new AntigravityError(`Unknown Antigravity mode: ${mode}`, "INVALID_MODE");
    const model = changes.model === null ? undefined : (changes.model ?? this.config.model);
    let thinkingOption =
      changes.thinkingOption === null
        ? undefined
        : (changes.thinkingOption ?? this.config.thinkingOption);
    // A model change without an explicit level keeps the level only if the new model offers it.
    if (
      changes.model !== undefined &&
      changes.thinkingOption === undefined &&
      thinkingOption !== undefined &&
      !thinkingOptionsFor(catalog, canonicalSelection({ model }, catalog).model).some(
        (option) => option.id === thinkingOption,
      )
    )
      thinkingOption = undefined;
    const config = { ...this.config, model, mode, thinkingOption };
    const selected = resolveSelection(config, catalog);
    const canonical = canonicalSelection(config, catalog);
    const modeChanged = mode !== this.config.mode;
    this.config = { ...config, model: canonical.model, thinkingOption: canonical.thinkingOption };
    this.selected = selected;
    // The running driver keeps its launch selection; the next idle prompt respawns it.
    this.publishConfig();
    if (modeChanged) this.publishModeNotice(this.state.type !== "dormant");
  }

  async interrupt(): Promise<void> {
    if (this.state.type !== "running") return;
    const { driver, turn } = this.state;
    this.state = { type: "stopping", driver };
    await driver.stop("interrupt");
    this.finishTools(turn, "canceled");
    this.emit({
      type: "session.turn",
      sessionId: this.options.id,
      turnId: turn.id,
      state: "canceled",
    });
    this.state = { type: "dormant" };
  }

  async close(): Promise<void> {
    const state = this.state;
    this.state = { type: "closed" };
    try {
      if (state.type !== "dormant" && state.type !== "closed") await state.driver.stop("close");
    } finally {
      await this.promptFiles.close();
    }
    if (state.type === "running") {
      this.finishTools(state.turn, "canceled");
      this.emit({
        type: "session.turn",
        sessionId: this.options.id,
        turnId: state.turn.id,
        state: "canceled",
      });
    }
  }

  private async command(prompt: ProviderPrompt, name: string, argumentsText: string): Promise<void> {
    const turn = newTurn();
    this.startTurn(prompt, turn, `/${name}${argumentsText ? ` ${argumentsText}` : ""}`);
    try {
      const text = await runNativeCommand(name, argumentsText, {
        launch: this.options.launch,
        cwd: this.config.cwd,
        env: this.config.env,
        mode: this.config.mode,
        slug: this.selected?.slug,
        effort: this.selected?.effort,
        readableDirectories: this.readableDirectories,
      });
      const id = `${turn.id}:command`;
      this.item({ type: "assistant_message", id, messageId: id, text });
      this.emit({ type: "session.turn", sessionId: this.options.id, turnId: turn.id, state: "completed" });
    } catch (error) {
      const failure = error instanceof AntigravityError ? error : new AntigravityError(String(error));
      this.emit({
        type: "session.turn",
        sessionId: this.options.id,
        turnId: turn.id,
        state: "failed",
        error: { message: failure.message, code: failure.code },
      });
    }
  }

  private startTurn(prompt: ProviderPrompt, turn: Turn, text: string): void {
    this.emit({
      type: "session.prompt_result",
      sessionId: this.options.id,
      clientMessageId: prompt.clientMessageId,
      result: { type: "turn", turnId: turn.id },
    });
    this.emit({ type: "session.turn", sessionId: this.options.id, turnId: turn.id, state: "started" });
    this.item({
      type: "user_message",
      id: prompt.clientMessageId,
      clientMessageId: prompt.clientMessageId,
      text,
    });
  }

  private publishModeNotice(pending = false): void {
    const notice = modeNotice(this.config.mode);
    if (pending) notice.description += " Applies from your next message.";
    this.emit({
      type: "session.notice",
      sessionId: this.options.id,
      notice: { id: `${this.options.id}:mode`, ...notice },
    });
  }

  private plan(): LaunchPlan {
    return {
      slug: this.selected?.slug,
      effort: this.selected?.effort,
      mode: this.config.mode,
      readableDirectories: this.readableDirectories,
    };
  }

  private async ensureDriver(): Promise<void> {
    if (this.state.type === "closed") throw new AntigravityError("Antigravity session is closed");
    if (this.readableDirectories.length === 0)
      this.readableDirectories = [await this.promptFiles.prepare()];
    if (this.state.type === "stopping") {
      await this.state.driver.stop("interrupt");
      this.state = { type: "dormant" };
    }
    const plan = this.plan();
    if (this.state.type === "idle" && this.state.driver.selection !== selection(plan)) {
      const driver = this.state.driver;
      this.state = { type: "stopping", driver };
      await driver.stop("close");
      this.state = { type: "dormant" };
    }
    if (this.state.type !== "dormant") return;
    this.reportedDenials.clear();
    const driver = startDriver({
      launch: this.options.launch,
      config: this.config,
      plan,
      conversationId: this.conversationId,
      onFrame: (frame) => this.accept(frame),
      onStderr: (text) => this.acceptStderr(text),
      onExit: (error) => this.failTurn(error),
    });
    this.state = { type: "starting", driver };
    try {
      const init = await driver.ready;
      if (this.conversationId !== null && init.conversation_id !== this.conversationId)
        throw new AntigravityError(
          "Antigravity restored a different conversation",
          "INVALID_RESUME",
        );
      // Never accept a silent substitution of the selected model or permission policy.
      if (plan.slug && init.init.model !== plan.slug)
        throw new AntigravityError(
          `Antigravity started ${init.init.model ?? "an unknown model"} instead of ${plan.slug}`,
          "MODEL_MISMATCH",
        );
      const expected = EXPECTED_PERMISSION_MODE[plan.mode];
      if (init.init.permission_mode !== expected)
        throw new AntigravityError(
          `Antigravity reported permission mode ${init.init.permission_mode ?? "none"}; ${plan.mode} requires ${expected}`,
          "MODE_MISMATCH",
        );
      this.reportedModel = init.init.model;
      this.conversationId = init.conversation_id;
      this.state = { type: "idle", driver };
      if (this.config.persist)
        this.emit({
          type: "session.persistence",
          sessionId: this.options.id,
          persistence: this.persistence(),
        });
      // Show the model agy picked when none was selected; open() publishes the first config.
      if (!plan.slug && this.opened) this.publishConfig();
    } catch (error) {
      this.state = { type: "dormant" };
      await driver.stop("interrupt");
      throw error;
    }
  }

  private accept(frame: Frame): void {
    if (this.state.type !== "running") return;
    const { turn, driver } = this.state;
    if (frame.event === "step_update") {
      this.acceptStep(frame.step_update, turn);
      return;
    }
    if (frame.event !== "result") return;
    const result = frame.result;
    this.lastTurnId = turn.id;
    this.reportResultDenials(result, turn);
    const outcome = turnOutcome(result);
    if (outcome !== "completed") {
      this.finishTools(turn, outcome);
      this.retire(driver);
      this.emit({
        type: "session.turn",
        sessionId: this.options.id,
        turnId: turn.id,
        state: outcome,
        error: { message: turnError(result) },
      });
    } else {
      this.finishTools(turn, "completed");
      this.state = { type: "idle", driver };
      this.emit({
        type: "session.turn",
        sessionId: this.options.id,
        turnId: turn.id,
        state: "completed",
      });
    }
  }

  private acceptStep(step: Step, turn: Turn): void {
    const id = `${turn.id}:${step.step_index}`;
    if (step.step_type === "agent_response") {
      const previous = turn.text.get(step.step_index) || "";
      const text = previous + step.text_delta;
      turn.text.set(step.step_index, text);
      if (step.text_delta) this.item({ type: "assistant_message", id, messageId: id, text });
      this.countUsage(step, turn);
    } else if (step.step_type === "checkpoint") {
      this.countUsage(step, turn);
    } else if (step.step_type === "tool" || step.step_type === "subagent") {
      for (const item of toolItems(step, id)) {
        turn.toolSteps.set(item.id, step.step_index);
        const shown = item.status === "completed" ? this.confirmAfterRefusal(turn, item) : item;
        turn.tools.set(shown.id, shown);
        this.item(shown);
      }
      if (step.state === "ERROR") this.reportStepDenial(step, turn);
      if (step.tool_name === "ask_question" || step.tool_info?.name === "ask_question")
        this.item({
          type: "notification",
          id: `${id}:question`,
          level: "warning",
          message:
            "Antigravity tried to ask a question. Headless mode cannot show questions, so Antigravity skipped it and chose for itself.",
        });
    }
  }

  private countUsage(step: Step, turn: Turn): void {
    if (step.state !== "DONE" || !step.usage || turn.usageSteps.has(step.step_index)) return;
    turn.usageSteps.add(step.step_index);
    turn.usage.inputTokens += step.usage.input_tokens;
    turn.usage.outputTokens += step.usage.output_tokens;
    turn.usage.cachedInputTokens += step.usage.cache_read_tokens;
    this.emit({
      type: "session.usage",
      sessionId: this.options.id,
      turnId: turn.id,
      usage: { ...turn.usage },
    });
  }

  private reportStepDenial(step: Step, turn: Turn): void {
    const denial = denialOf(step);
    if (!denial || turn.deniedSteps.has(step.step_index)) return;
    turn.deniedSteps.add(step.step_index);
    if (denial.kind === "approval" && turn.refusedAt === null) turn.refusedAt = step.step_index;
    const title =
      denial.kind === "rule"
        ? `Denied by ${this.modeLabel()} rules: ${denial.resource}`
        : `Refused, needs approval Antigravity cannot ask for: ${denial.resource}`;
    this.emit({
      type: "session.notice",
      sessionId: this.options.id,
      notice: { id: `${turn.id}:denied:${step.step_index}`, severity: "warning", title, description: denial.message },
    });
    this.item({ type: "notification", id: `${turn.id}:${step.step_index}:denied`, level: "warning", message: title });
  }

  // Native results contain every approval refusal since this driver started; deny-rule hits only
  // appear as tool errors (agy 1.4.12), which reportStepDenial handles.
  private reportResultDenials(result: Result, turn: Turn): void {
    const denied = takeNewDenials(result.denied_actions, this.reportedDenials);
    if (denied.length > 0) {
      this.emit({
        type: "session.notice",
        sessionId: this.options.id,
        notice: {
          id: `${turn.id}:denied`,
          severity: "warning",
          title: denialNoticeTitle(denied),
          description: `Antigravity refused ${denied.map((action) => action.display_name || action.action).join(", ")} because it needs an approval headless mode cannot ask for.`,
        },
      });
    }
    if (denied.length > 0 && !result.response.trim()) {
      this.item({
        type: "notification",
        id: `${turn.id}:ended-early`,
        level: "warning",
        message:
          "Antigravity ended the turn after a refused action without a reply. Tool steps after the refusal are shown as not confirmed.",
      });
    }
  }

  // agy prints its headless refusal notice on stderr, often after the result frame.
  private acceptStderr(text: string): void {
    const lines = (this.stderrPartial + text).split(/\r?\n/);
    this.stderrPartial = (lines.pop() ?? "").slice(-4096);
    const refusals = lines.filter((line) => /denied|permission|allow-rule/i.test(line));
    const turnId = this.state.type === "running" ? this.state.turn.id : this.lastTurnId;
    if (refusals.length === 0 || turnId === null) return;
    this.stderrNotices += 1;
    this.emit({
      type: "session.notice",
      sessionId: this.options.id,
      notice: {
        id: `${turnId}:stderr:${this.stderrNotices}`,
        severity: "warning",
        title: "Antigravity reported a refused action",
        description: refusals.join("\n").slice(0, 600),
      },
    });
  }

  private modeLabel(): string {
    return this.config.mode === "read-only" ? "read-only" : this.config.mode === "workspace-edits" ? "workspace-edits" : "session";
  }

  private failTurn(error: AntigravityError): void {
    const state = this.state;
    if (state.type !== "running" && state.type !== "idle") return;
    this.retire(state.driver);
    if (state.type === "running") {
      this.finishTools(state.turn, "failed");
      this.emit({
        type: "session.turn",
        sessionId: this.options.id,
        turnId: state.turn.id,
        state: "failed",
        error: { message: error.message, code: error.code },
      });
    } else
      this.emit({
        type: "session.runtime_failed",
        sessionId: this.options.id,
        error: { message: error.message, code: error.code },
      });
  }

  private retire(driver: Driver): void {
    this.state = { type: "stopping", driver };
    void driver.stop("interrupt").then(() => {
      if (this.state.type === "stopping" && this.state.driver === driver)
        this.state = { type: "dormant" };
      return undefined;
    });
  }

  private finishTools(turn: Turn, status: "completed" | "failed" | "canceled"): void {
    for (const item of turn.tools.values()) {
      if (item.status !== "running") continue;
      if (status === "failed") this.item({ ...item, status, error: "Antigravity turn failed" });
      else if (status === "completed")
        this.item(this.confirmAfterRefusal(turn, { ...item, status, error: null }));
      else this.item({ ...item, status, error: null });
    }
  }

  // After headless agy refuses an approval it can end the turn and report later steps as DONE
  // without running them (live `we` probe: the shell command never ran). Such steps are shown
  // as failed with an explanation, never as completed.
  private confirmAfterRefusal(turn: Turn, item: ToolItem): ToolItem {
    const index = turn.toolSteps.get(item.id);
    if (turn.refusedAt === null || index === undefined || index <= turn.refusedAt) return item;
    turn.unconfirmed.add(item.id);
    this.item({
      type: "notification",
      id: `${turn.id}:unconfirmed`,
      level: "warning",
      message: `${turn.unconfirmed.size} tool ${turn.unconfirmed.size === 1 ? "step" : "steps"} after a refused action reported done, but Antigravity may not have run ${turn.unconfirmed.size === 1 ? "it" : "them"}. Check the workspace before relying on the result.`,
    });
    return {
      ...item,
      status: "failed",
      error:
        "Not confirmed: Antigravity refused an earlier action in this turn and reported this step done, but it may not have run.",
      metadata: { ...item.metadata, unverified: true },
    };
  }

  private persistence(): ProviderPersistence {
    if (this.conversationId === null) throw new AntigravityError("Antigravity has no conversation");
    return { version: 1, data: { conversationId: this.conversationId } };
  }

  private publishConfig(): void {
    const catalog = this.options.catalog();
    const shown = this.config.model
      ? canonicalSelection(this.config, catalog)
      : this.reportedModel
        ? canonicalSelection({ model: this.reportedModel }, catalog)
        : {};
    this.emit({
      type: "session.config",
      sessionId: this.options.id,
      config: {
        model: shown.model,
        mode: this.config.mode,
        thinkingOption: shown.thinkingOption,
        models: catalog.models,
        modes: catalog.modes,
        thinkingOptions: thinkingOptionsFor(catalog, shown.model),
        settings: [],
      },
    });
  }
  private item(item: ProviderTimelineItem): void {
    this.emit({ type: "timeline.item", sessionId: this.options.id, item });
  }
  private emit(event: ProviderEvent): void {
    this.options.emit(event);
  }
}

function newTurn(): Turn {
  return {
    id: randomUUID(),
    text: new Map(),
    usageSteps: new Set(),
    tools: new Map(),
    usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
    refusedAt: null,
    deniedSteps: new Set(),
    toolSteps: new Map(),
    unconfirmed: new Set(),
  };
}

// Native results contain every denial since this driver started, including repeated actions.
function takeNewDenials(actions: Result["denied_actions"], reported: Map<string, number>) {
  const counts = new Map<string, number>();
  const fresh = actions.filter((action) => {
    const key = JSON.stringify([action.action, action.display_name]);
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return count > (reported.get(key) ?? 0);
  });
  for (const [key, count] of counts) reported.set(key, Math.max(count, reported.get(key) ?? 0));
  return fresh;
}

function denialNoticeTitle(actions: Result["denied_actions"]): string {
  if (actions.length > 1) return `${actions.length} actions refused`;
  return actions[0].action === "command" ? "Shell command refused" : "Action refused";
}

export { diagnostic };
