import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ImportWarning,
  parseTemplateManifest,
  TEMPLATE_MANIFEST_FILE,
  type TemplateManifest,
  type TemplateRecommendedFlags,
} from "@loredesk/core";

export interface LoadedTemplate {
  name: string;
  dir: string;
  manifest: TemplateManifest;
}

export interface InitOutput {
  dbPath: string;
  template: string | null;
  conceptsImported: number;
  actorsAdded: { id: string; name: string }[];
  recommendedFlags: TemplateRecommendedFlags;
  nextCommands: {
    serve: string;
    connect: string[];
  };
  warnings: ImportWarning[];
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Locates the bundled templates directory, checking both the built package layout
 * (`dist/templates` next to `cli.js`) and the monorepo root fallback (`templates/`).
 */
export function resolveTemplatesDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [resolve(here, "templates"), resolve(here, "../../../templates")];
  for (const dir of candidates) {
    if (isDirectory(dir)) return dir;
  }
  throw new Error(
    `Could not locate Loredesk templates directory (checked: ${candidates.join(", ")})`,
  );
}

/** Lists valid template names (sorted alphabetically) found under `templatesRoot`. */
export function listAvailableTemplates(templatesRoot = resolveTemplatesDir()): string[] {
  if (!isDirectory(templatesRoot)) return [];
  return readdirSync(templatesRoot, { withFileTypes: true })
    .filter((entry) => {
      if (!entry.isDirectory() || entry.name.startsWith(".")) return false;
      return existsSync(join(templatesRoot, entry.name, TEMPLATE_MANIFEST_FILE));
    })
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

/** Loads and validates a named template's `loredesk.template.json` manifest. */
export async function loadTemplate(
  name: string,
  templatesRoot = resolveTemplatesDir(),
): Promise<LoadedTemplate> {
  const available = listAvailableTemplates(templatesRoot);
  if (!available.includes(name)) {
    const suffix =
      available.length > 0 ? ` (available: ${available.join(", ")})` : " (no templates found)";
    throw new Error(`Unknown template '${name}'${suffix}`);
  }

  const dir = join(templatesRoot, name);
  const manifestPath = join(dir, TEMPLATE_MANIFEST_FILE);
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(await readFile(manifestPath, "utf8")) as unknown;
  } catch (error) {
    throw new Error(
      `Failed to parse ${TEMPLATE_MANIFEST_FILE} for template '${name}': ${(error as Error).message}`,
    );
  }

  const manifest = parseTemplateManifest(rawJson);
  if (manifest.name !== name) {
    throw new Error(`Template manifest name '${manifest.name}' does not match directory '${name}'`);
  }

  return { name, dir, manifest };
}

/** Loads and validates every available starter template sorted alphabetically by name. */
export async function loadAllTemplates(
  templatesRoot = resolveTemplatesDir(),
): Promise<LoadedTemplate[]> {
  const names = listAvailableTemplates(templatesRoot);
  const loaded: LoadedTemplate[] = [];
  for (const name of names) {
    loaded.push(await loadTemplate(name, templatesRoot));
  }
  return loaded;
}

export interface TemplateListItem {
  name: string;
  title: string;
  description: string;
  project_kinds: string[];
  suggested_actors: { id: string; name: string }[];
  recommended_flags: TemplateRecommendedFlags;
}

export function toTemplateListItem(loaded: LoadedTemplate): TemplateListItem {
  return {
    name: loaded.manifest.name,
    title: loaded.manifest.title,
    description: loaded.manifest.description,
    project_kinds: loaded.manifest.project_kinds,
    suggested_actors: loaded.manifest.suggested_actors,
    recommended_flags: loaded.manifest.recommended_flags,
  };
}

export function formatTemplateListText(templates: readonly LoadedTemplate[]): string {
  if (templates.length === 0) {
    return "No starter templates found.\n";
  }
  const lines: string[] = ["Available starter templates:", ""];
  for (const loaded of templates) {
    const { manifest } = loaded;
    const kinds = manifest.project_kinds.join(" -> ");
    const actors = manifest.suggested_actors.map((a) => `${a.id} (${a.name})`).join(", ");
    const flagArgs = formatRecommendedFlagArgs(manifest.recommended_flags);
    lines.push(`  ${manifest.name} — ${manifest.title}`);
    lines.push(`    ${manifest.description}`);
    lines.push(`    Kinds:  ${kinds}`);
    if (actors !== "") {
      lines.push(`    Actors: ${actors}`);
    }
    if (flagArgs.length > 0) {
      lines.push(`    Flags:  ${flagArgs.join(" ")}`);
    }
    lines.push("");
  }
  lines.push("Initialize a desk with:");
  lines.push("  npx loredesk init --template <name>");
  lines.push("");
  return lines.join("\n");
}

function quoteShellArg(arg: string): string {
  if (/^[a-zA-Z0-9_./:@=-]+$/.test(arg)) return arg;
  return JSON.stringify(arg);
}

/** Converts manifest `recommended_flags` keys (snake_case) to CLI arguments (`--kebab-case`). */
export function formatRecommendedFlagArgs(flags: TemplateRecommendedFlags): string[] {
  const args: string[] = [];
  for (const [key, value] of Object.entries(flags)) {
    if (value === undefined || value === false) continue;
    const flagName = `--${key.replaceAll("_", "-")}`;
    if (value === true) {
      args.push(flagName);
    } else {
      args.push(flagName, String(value));
    }
  }
  return args;
}

export function buildInitNextCommands(options: {
  customDbPath?: string;
  recommendedFlags: TemplateRecommendedFlags;
  suggestedActors: readonly { id: string; name: string }[];
}): { serve: string; connect: string[] } {
  const serveArgs = ["npx", "loredesk"];
  if (options.customDbPath !== undefined) {
    serveArgs.push("--db", quoteShellArg(options.customDbPath));
  }
  for (const arg of formatRecommendedFlagArgs(options.recommendedFlags)) {
    serveArgs.push(quoteShellArg(arg));
  }

  const agentActors = options.suggestedActors
    .map((actor) => actor.id)
    .filter((id) => id.startsWith("agent:"));
  const connectTargets = agentActors.length > 0 ? agentActors : ["agent:assistant"];
  const dbSuffix =
    options.customDbPath !== undefined ? ` --db ${quoteShellArg(options.customDbPath)}` : "";

  return {
    serve: serveArgs.join(" "),
    connect: connectTargets.map((actor) => `loredesk connect ${actor}${dbSuffix}`),
  };
}

export function formatInitText(output: InitOutput): string {
  const lines: string[] = [];
  if (output.template !== null) {
    lines.push(`Initialized Loredesk desk (${output.template}) at ${output.dbPath}`);
    lines.push(`  Concepts: ${output.conceptsImported} imported`);
    if (output.actorsAdded.length > 0) {
      lines.push(`  Actors:   ${output.actorsAdded.map((a) => `${a.id} (${a.name})`).join(", ")}`);
    }
  } else {
    lines.push(`Initialized empty Loredesk desk at ${output.dbPath}`);
  }

  const flagArgs = formatRecommendedFlagArgs(output.recommendedFlags);
  if (flagArgs.length > 0) {
    lines.push(`  Flags:    ${flagArgs.join(" ")}`);
  }

  lines.push("", "Start the desk:", `  ${output.nextCommands.serve}`);
  lines.push("", "Connect an agent:");
  for (const cmd of output.nextCommands.connect) {
    lines.push(`  ${cmd}`);
  }
  lines.push("");
  return lines.join("\n");
}
