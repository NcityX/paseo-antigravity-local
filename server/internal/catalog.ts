// Derived from getpaseo/paseo plugins/antigravity-provider (Apache-2.0) at 8018231a.
// Local changes: groups effort-suffixed slugs into one model with per-model thinking options,
// discovers defaults with the quota-free `-p /effort` command, adds enforced permission modes,
// and resolves a selection to one exact listed slug.
import type {
  ProviderCatalog,
  ProviderLaunch,
  ProviderModel,
  ProviderStatus,
  ProviderThinkingOption,
} from "@getpaseo/plugin/server/provider";
import { modes, DEFAULT_MODE, isModeId } from "./modes.js";
import { probe } from "./process.js";
import { AntigravityError } from "./wire.js";

export const MINIMUM_VERSION = [1, 4, 12] as const;

export interface ListedModel {
  slug: string;
  label: string;
}

/** One launchable choice: the exact listed slug plus the effort to pass with it. */
export interface Selection {
  slug: string;
  effort?: string;
}

interface Variant {
  effort: string;
  slug: string;
  label: string;
}

export function parseModels(output: string): ListedModel[] {
  const models: ListedModel[] = [];
  for (const line of output.trim().split(/\r?\n/)) {
    const [slug, label, ...extra] = line.split("\t");
    if (!slug || !label || extra.length > 0)
      throw new AntigravityError("Invalid `agy models` output", "INVALID_CATALOG");
    if (models.some((model) => model.slug === slug))
      throw new AntigravityError(`Duplicate Antigravity model: ${slug}`, "INVALID_CATALOG");
    models.push({ slug, label });
  }
  return models;
}

// A variant is a slug whose last segment repeats the parenthesized effort in its label,
// e.g. `gemini-4-argon-high` / `Gemini 4 Argon (High)`. Nothing is assumed about which levels exist.
function variantOf(model: ListedModel): (Variant & { base: string; family: string }) | null {
  const slug = /^(.+)-([a-z]+)$/.exec(model.slug);
  const label = /^(.+?)\s*\(([^()]+)\)$/.exec(model.label);
  if (!slug || !label || slug[2] !== label[2].toLowerCase()) return null;
  return {
    base: slug[1],
    family: label[1],
    effort: slug[2],
    slug: model.slug,
    label: label[2],
  };
}

export interface EffortProbe {
  adjustable: boolean;
  current?: string;
  available?: string[];
}

export function buildModels(
  listed: readonly ListedModel[],
  efforts: ReadonlyMap<string, EffortProbe | null>,
): ProviderModel[] {
  const families = new Map<string, { family: string; variants: Variant[] }>();
  for (const model of listed) {
    const variant = variantOf(model);
    if (!variant) continue;
    const entry = families.get(variant.base) ?? { family: variant.family, variants: [] };
    entry.variants.push(variant);
    families.set(variant.base, entry);
  }
  const models: ProviderModel[] = [];
  const emitted = new Set<string>();
  for (const model of listed) {
    const variant = variantOf(model);
    const family = variant ? families.get(variant.base) : undefined;
    // A lone variant is not a choice of effort; keep it as its own exact model.
    if (!variant || !family || family.variants.length < 2) {
      models.push({ id: model.slug, label: model.label, metadata: { slug: model.slug } });
      continue;
    }
    if (emitted.has(variant.base)) continue;
    emitted.add(variant.base);
    const probed = efforts.get(variant.base) ?? null;
    const order = probed?.available ?? [];
    const variants = [...family.variants].sort((left, right) => rank(order, left) - rank(order, right));
    const defaultEffort =
      probed?.current && variants.some((entry) => entry.effort === probed.current)
        ? probed.current
        : variants[0].effort;
    const thinkingOptions: ProviderThinkingOption[] = variants.map((entry) => ({
      id: entry.effort,
      label: entry.label,
      description: `Launches ${entry.slug} with --effort ${entry.effort}`,
      isDefault: entry.effort === defaultEffort,
      metadata: { slug: entry.slug },
    }));
    models.push({
      id: variant.base,
      label: family.family,
      aliases: variants.map((entry) => entry.slug),
      thinkingOptions,
      defaultThinkingOptionId: defaultEffort,
      metadata: {
        slugs: Object.fromEntries(variants.map((entry) => [entry.effort, entry.slug])),
        effortSource: probed ? "agy -p /effort" : "agy models slugs",
      },
    });
  }
  return models;
}

function rank(order: readonly string[], variant: Variant): number {
  const index = order.indexOf(variant.effort);
  return index < 0 ? order.length : index;
}

export function parseEffortProbe(output: string): EffortProbe {
  const payload = JSON.parse(output.trim().split(/\r?\n/).pop() ?? "") as {
    status?: string;
    command?: { data?: { adjustable?: unknown; current?: unknown; available?: unknown } };
  };
  const data = payload.command?.data;
  if (payload.status !== "SUCCESS" || !data || typeof data.adjustable !== "boolean")
    throw new AntigravityError("Invalid `agy -p /effort` output", "INVALID_CATALOG");
  return {
    adjustable: data.adjustable,
    current: typeof data.current === "string" ? data.current : undefined,
    available: Array.isArray(data.available)
      ? data.available.filter((entry): entry is string => typeof entry === "string")
      : undefined,
  };
}

async function probeEffort(
  launch: ProviderLaunch,
  base: string,
  cwd?: string,
): Promise<EffortProbe | null> {
  try {
    const output = await probe({
      launch,
      args: ["-p", "/effort", "--model", base, "--output-format", "json"],
      cwd,
    });
    const parsed = parseEffortProbe(output);
    return parsed.adjustable ? parsed : null;
  } catch {
    // Discovery still has the exact listed slugs; only the default and order are lost.
    return null;
  }
}

export async function getCatalog(launch: ProviderLaunch, cwd?: string): Promise<ProviderCatalog> {
  const listed = parseModels(await probe({ launch, args: ["models"], cwd }));
  const bases = new Map<string, number>();
  for (const model of listed) {
    const variant = variantOf(model);
    if (variant) bases.set(variant.base, (bases.get(variant.base) ?? 0) + 1);
  }
  const grouped = [...bases].filter(([, count]) => count > 1).map(([base]) => base);
  const probed = await Promise.all(grouped.map((base) => probeEffort(launch, base, cwd)));
  const efforts = new Map(grouped.map((base, index) => [base, probed[index]]));
  return { models: buildModels(listed, efforts), modes, thinkingOptions: [], defaultMode: DEFAULT_MODE };
}

export function parseVersion(version: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function atLeast(version: readonly number[], minimum: readonly number[]): boolean {
  for (let index = 0; index < minimum.length; index += 1) {
    if (version[index] !== minimum[index]) return version[index] > minimum[index];
  }
  return true;
}

export async function getStatus(launch: ProviderLaunch): Promise<ProviderStatus> {
  const minimum = MINIMUM_VERSION.join(".");
  try {
    const raw = (await probe({ launch, args: ["--version"] })).trim();
    const version = parseVersion(raw);
    if (!version)
      return {
        available: false,
        diagnostic: `Could not read the Antigravity version. Update \`agy\` to ${minimum} or later.`,
      };
    if (!atLeast(version, MINIMUM_VERSION))
      return {
        available: false,
        diagnostic: `Antigravity ${raw} is unsupported. Update \`agy\` to ${minimum} or later.`,
      };
    parseModels(await probe({ launch, args: ["models"] }));
    return { available: true };
  } catch (error) {
    if (!(error instanceof AntigravityError)) throw error;
    return { available: false, diagnostic: error.message };
  }
}

/** Resolves a Paseo selection to one exact slug listed by `agy models`; never substitutes. */
export function resolveSelection(
  config: { model?: string; mode?: string; thinkingOption?: string },
  catalog: ProviderCatalog,
): Selection | null {
  if (config.mode !== undefined && !isModeId(config.mode))
    throw new AntigravityError(`Unknown Antigravity mode: ${config.mode}`, "INVALID_MODE");
  if (!config.model) {
    if (config.thinkingOption)
      throw new AntigravityError(
        "Choose an Antigravity model before choosing its thinking level",
        "INVALID_THINKING",
      );
    return null;
  }
  const model =
    catalog.models.find((entry) => entry.id === config.model) ??
    catalog.models.find((entry) => entry.aliases?.includes(config.model ?? ""));
  if (!model)
    throw new AntigravityError(`Unknown Antigravity model: ${config.model}`, "INVALID_MODEL");
  const options = model.thinkingOptions ?? [];
  if (options.length === 0) {
    if (config.thinkingOption)
      throw new AntigravityError(
        `${model.label} has no selectable thinking level`,
        "INVALID_THINKING",
      );
    return { slug: model.id };
  }
  // A saved full slug such as `gemini-4-argon-high` carries its own effort.
  const encoded = options.find((option) => option.metadata?.slug === config.model);
  if (encoded && config.thinkingOption && config.thinkingOption !== encoded.id)
    throw new AntigravityError(
      `${config.model} conflicts with thinking level ${config.thinkingOption}`,
      "INVALID_THINKING",
    );
  const effort = config.thinkingOption ?? encoded?.id ?? model.defaultThinkingOptionId;
  const option = options.find((entry) => entry.id === effort);
  if (!option || typeof option.metadata?.slug !== "string")
    throw new AntigravityError(
      `${model.label} has no "${effort}" thinking level (available: ${options.map((entry) => entry.id).join(", ")})`,
      "INVALID_THINKING",
    );
  return { slug: option.metadata.slug, effort: option.id };
}

/** The Paseo-facing model ID and thinking option for a selection. */
export function canonicalSelection(
  config: { model?: string; thinkingOption?: string },
  catalog: ProviderCatalog,
): { model?: string; thinkingOption?: string } {
  if (!config.model) return {};
  const model =
    catalog.models.find((entry) => entry.id === config.model) ??
    catalog.models.find((entry) => entry.aliases?.includes(config.model ?? ""));
  if (!model) return { model: config.model };
  const selection = resolveSelection({ model: config.model, thinkingOption: config.thinkingOption }, catalog);
  return { model: model.id, thinkingOption: selection?.effort };
}

export function thinkingOptionsFor(
  catalog: ProviderCatalog,
  modelId: string | undefined,
): readonly ProviderThinkingOption[] {
  if (!modelId) return [];
  return catalog.models.find((entry) => entry.id === modelId)?.thinkingOptions ?? [];
}
