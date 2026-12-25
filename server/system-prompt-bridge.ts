import type { ProviderInput } from "@getpaseo/plugin/server/provider";

// The SDK sends systemPrompt as metadata. Also deliver it as context to agents
// that ignore metadata. Both new and persisted sessions enter via session.open.
export function systemPromptBridge() {
  const pending = new Map<string, string>();
  return (input: ProviderInput): ProviderInput => {
    if (input.type === "session.open") {
      const text = input.config.systemPrompt;
      if (text?.trim()) pending.set(input.sessionId, text);
      else pending.delete(input.sessionId);
    }
    if (input.type === "session.close") pending.delete(input.sessionId);
    if (input.type !== "session.prompt" || input.prompt.input.type !== "message") return input;
    const text = pending.get(input.sessionId);
    if (!text) return input;
    pending.delete(input.sessionId);
    return {
      ...input,
      prompt: {
        ...input.prompt,
        input: { type: "message", content: [{ type: "text", text: text + "\n\n" }, ...input.prompt.input.content] },
      },
    };
  };
}
