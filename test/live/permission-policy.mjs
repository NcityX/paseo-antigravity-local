// Answer policy for live ACP probes. Approves only what the probe expects, once; refuses the rest.
// Never selects allow_always. Used by probe harnesses, never by the provider.
import path from "node:path";

/**
 * @param {{ toolCall: { toolCallId: string, title?: string, kind?: string, content?: unknown[] }, options: { optionId: string, name: string, kind: string }[] }} request
 * @param {{ commands?: string[], tools?: string[], workspace?: string, answer?: string }} expected
 * @returns {{ outcome: "selected", optionId: string } | { outcome: "cancelled" }}
 */
export function answerPermission(request, expected) {
  const { toolCall, options } = request;
  const once = options.find((option) => option.kind === "allow_once");
  const refuse = options.find((option) => option.kind === "reject_once");
  const select = (option) => (option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" });
  const title = (toolCall.title ?? "").trim();
  if (toolCall.toolCallId.startsWith("interaction_")) {
    const choice = options.find((option) => option.name === expected.answer);
    return choice ? select(choice) : select(refuse);
  }
  if (toolCall.kind === "execute") return select((expected.commands ?? []).includes(title) ? once : refuse);
  if (toolCall.kind === "edit") {
    const paths = (toolCall.content ?? []).map((entry) => (entry && typeof entry === "object" ? entry.path : undefined));
    const inside =
      expected.workspace !== undefined &&
      paths.length > 0 &&
      paths.every((entry) => typeof entry === "string" && !path.relative(expected.workspace, entry).startsWith(".."));
    return select(inside ? once : refuse);
  }
  return select((expected.tools ?? []).includes(title) ? once : refuse);
}
