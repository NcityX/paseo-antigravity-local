// Derived from getpaseo/paseo plugins/antigravity-provider (Apache-2.0) at 8018231a.
// Local changes: maps the agy 1.4.12 tool names (read_file/write_file with `Path`) next to the
// older names, adds search/fetch/list cards, one card per subagent, and permission-denial parsing.
import type {
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import type { Step } from "./wire.js";

type ToolItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;

export function toolItems(step: Step, id: string): ToolItem[] {
  const subagents = step.subagent_info?.subagents ?? [];
  if (subagents.length > 1)
    return subagents.map((child, index) =>
      withStatus(step, {
        id: `${id}:${index}`,
        name: step.tool_name || "Antigravity subagent",
        detail: subagentDetail(child),
        metadata: { subagent: child },
      }),
    );
  return [toolItem(step, id)];
}

export function toolItem(step: Step, id: string): ToolItem {
  const child = step.subagent_info?.subagents[0];
  return withStatus(step, {
    id,
    name: step.tool_name || step.tool_info?.name || "Antigravity tool",
    detail: child ? subagentDetail(child) : toolDetail(step),
    metadata: child ? { subagent: child } : undefined,
  });
}

function withStatus(
  step: Step,
  base: { id: string; name: string; detail: ProviderToolCallDetail; metadata?: ToolItem["metadata"] },
): ToolItem {
  const item = { type: "tool_call" as const, callId: base.id, ...base };
  if (base.metadata === undefined) delete item.metadata;
  if (step.state === "ERROR") {
    const error = step.tool_info?.error ? step.tool_info.error.message : "Antigravity tool failed";
    return { ...item, status: "failed", error };
  }
  if (step.state === "DONE") return { ...item, status: "completed", error: null };
  if (step.state === "CANCELED") return { ...item, status: "canceled", error: null };
  return { ...item, status: "running", error: null };
}

function subagentDetail(child: NonNullable<Step["subagent_info"]>["subagents"][number]): ProviderToolCallDetail {
  return {
    type: "sub_agent",
    subAgentType: child.type_name,
    description: child.initial_prompt,
    childSessionId: child.conversation_id === null ? undefined : child.conversation_id,
    log: child.log_uri,
  };
}

function text(parameters: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = parameters[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function toolDetail(step: Step): ProviderToolCallDetail {
  const info = step.tool_info;
  if (!info) return { type: "plain_text", label: step.tool_name, text: "" };
  const parameters = info.parameters;
  const path = text(parameters, "Path", "AbsolutePath", "TargetFile", "File", "FilePath");
  switch (info.name) {
    case "run_command": {
      const command = text(parameters, "CommandLine", "Command");
      if (command)
        return { type: "shell", command, cwd: text(parameters, "Cwd"), output: info.output };
      break;
    }
    case "read_file":
    case "view_file":
      if (path) return { type: "read", filePath: path, content: info.output };
      break;
    case "write_file":
    case "write_to_file":
      if (path) return { type: "write", filePath: path };
      break;
    case "replace_file_content":
    case "multi_replace_file_content":
    case "sed_file":
      if (path) return { type: "edit", filePath: path };
      break;
    case "grep_search":
    case "find_by_name": {
      const query = text(parameters, "Query", "Pattern", "SearchPattern");
      if (query)
        return {
          type: "search",
          query,
          toolName: info.name === "grep_search" ? "grep" : "glob",
          content: info.output,
        };
      break;
    }
    case "search_web": {
      const query = text(parameters, "query", "Query");
      if (query) return { type: "search", query, toolName: "web_search", content: info.output };
      break;
    }
    case "read_url_content": {
      const url = text(parameters, "Url", "URL", "url");
      if (url) return { type: "fetch", url, result: info.output };
      break;
    }
    case "list_dir":
      if (path || text(parameters, "DirectoryPath"))
        return {
          type: "plain_text",
          label: path ?? text(parameters, "DirectoryPath"),
          text: info.output,
          icon: "eye",
        };
      break;
  }
  // Native frames summarize writes; they do not carry the file contents or diff.
  return { type: "unknown", input: info.parameters, output: info.error?.message || info.output };
}

export interface Denial {
  kind: "rule" | "approval";
  resource: string;
  message: string;
}

/**
 * Recognizes the native permission refusals observed on agy 1.4.12 tool errors:
 * `Permission denied for write_file(/x). Matches user-configured deny rule.` (deny rule) and
 * `user denied permission for write_file(/x)` (an ask that headless mode refused).
 */
export function denialOf(step: Step): Denial | null {
  const message = step.tool_info?.error?.message;
  if (!message || !/permission check failed|permission denied|denied permission/i.test(message))
    return null;
  const first = message.split("\n")[0];
  const resource =
    /denied (?:permission )?for ([a-z_]+\(.*?\))(?:\.|$|\s)/i.exec(first)?.[1] ??
    /Permission denied for ([a-z_]+\(.*\))/i.exec(first)?.[1] ??
    step.tool_name;
  const kind = /deny rule/i.test(first) ? "rule" : "approval";
  return { kind, resource, message: first };
}
