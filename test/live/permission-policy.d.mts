export function answerPermission(
  request: {
    toolCall: { toolCallId: string; title?: string; kind?: string; content?: unknown[] };
    options: { optionId: string; name: string; kind: string }[];
  },
  expected: { commands?: string[]; tools?: string[]; workspace?: string; answer?: string },
): { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
