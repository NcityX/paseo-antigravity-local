import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const acpSettings = defineSettings({
  id: "acp",
  scope: "host",
  version: 1,
  schema: z.object({
    processPerSession: z.boolean().default(false),
    sandbox: z.boolean().default(false),
  }),
});

export type AcpOptions = z.output<typeof acpSettings.schema>;
