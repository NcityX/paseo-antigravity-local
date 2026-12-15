// Derived from getpaseo/paseo plugins/antigravity-provider (Apache-2.0) at 8018231a.
// Local changes: the image directory is created before launch so restricted modes can grant
// read_file on exactly that directory; text attachments are inlined as text.
// Text attachments already arrive as `type: "text"` parts with a `text` field.
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ProviderPrompt } from "@getpaseo/plugin/server/provider";
import { AntigravityError } from "./wire.js";

interface EncodedPrompt {
  text: string;
  nativeText: string;
}

export class PromptFiles {
  private directory: string | null = null;

  /** Creates the private image directory and returns its resolved path. */
  async prepare(): Promise<string> {
    if (this.directory === null) {
      const created = await mkdtemp(path.join(os.tmpdir(), "paseo-antigravity-images-"));
      await chmod(created, 0o700);
      this.directory = await realpath(created);
    }
    return this.directory;
  }

  async encode(prompt: ProviderPrompt): Promise<EncodedPrompt> {
    if (
      prompt.input.type !== "message" ||
      prompt.delivery === "steer" ||
      prompt.outputSchema !== undefined
    )
      throw new AntigravityError("Antigravity supports messages only");
    const parts = prompt.input.content.map((part) => {
      if (part.type === "text") return part;
      if (part.type === "image") return { ...part, extension: imageExtension(part.mimeType) };
      const inlined = attachmentText(part);
      if (inlined !== null) return { type: "text" as const, text: inlined };
      throw new AntigravityError("Antigravity supports text, image and text attachment content only");
    });
    const text: string[] = [];
    const native: string[] = [];
    for (const part of parts) {
      if (part.type === "text") {
        text.push(part.text);
        native.push(part.text);
      } else if (part.type === "image") {
        const extension = part.extension;
        const directory = await this.prepare();
        const file = path.join(directory, `${randomUUID()}.${extension}`);
        await writeFile(file, Buffer.from(part.data, "base64"), { flag: "wx", mode: 0o600 });
        await chmod(file, 0o600);
        native.push(`Attached image: ${file}`);
      }
    }
    return { text: text.join("\n"), nativeText: native.join("\n") };
  }

  async close(): Promise<void> {
    if (this.directory !== null) {
      await rm(this.directory, { recursive: true, force: true });
      this.directory = null;
    }
  }
}

function imageExtension(mimeType: string): string {
  const match = /^image\/([a-z0-9][a-z0-9.+-]*)$/i.exec(mimeType);
  if (!match) throw new AntigravityError(`Expected an image MIME type, received ${mimeType}`);
  const subtype = match[1].toLowerCase();
  if (subtype === "jpeg") return "jpg";
  if (subtype === "svg+xml") return "svg";
  return subtype;
}

type Content = Extract<ProviderPrompt["input"], { type: "message" }>["content"][number];

function attachmentText(part: Content): string | null {
  switch (part.type) {
    case "github_issue":
    case "github_pr":
    case "forge_issue":
    case "forge_change_request":
      return [`${part.title} (#${part.number}) ${part.url}`, part.body ?? ""].filter(Boolean).join("\n\n");
    default:
      return null;
  }
}
