import { parse } from "yaml";
import { type ConceptDocument, serializeConceptFile } from "../frontmatter.js";
import { type BundleFile, DEFAULT_CONCEPT_TYPE, type ImportWarning } from "../okf/types.js";
import {
  allocateConceptIds,
  attachmentPlaceholder,
  classifyUrlScheme,
  compareStrings,
  decodeUtf8,
  formatMarkdownLink,
  relativeConceptLink,
  resolveRelativePosixPath,
  rewriteMarkdownLinksLinear,
  safeDecodeUriComponent,
  slugifyPath,
  slugifySegment,
  stripDangerousHtmlInMarkdown,
  stripQuery,
  stripUnsafeMarkdownLinks,
  transformOutsideCode,
} from "./common.js";
import { buildProvenance, sha256Prefixed } from "./provenance.js";
import type { ConverterResult, ConvertOptions, SkippedSourceItem, SourceFile } from "./types.js";

const DEFAULT_GUIDELINE_TYPE = "Guideline";
const NON_MD_EXT_RE = /\.([a-z0-9]{1,12})$/i;
const WIKILINK_RE = /(!?)\[\[([^[\]\r\n]+)\]\]/g;

interface ClassifiedInstructionFile {
  desiredId: string;
  defaultType: string;
  semanticTags: string[];
  fallbackTitle: string;
}

interface AgentsMdNote {
  sourcePath: string;
  relWithoutExt: string;
  dir: string;
  basename: string;
  conceptId: string;
  doc: ConceptDocument & { type: string };
  aliases: string[];
  rawBody: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripTrailingCr(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function stripInstructionExt(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".markdown")) return path.slice(0, -9);
  if (lower.endsWith(".mdc")) return path.slice(0, -4);
  if (lower.endsWith(".md")) return path.slice(0, -3);
  return path;
}

function isInstructionLinkExt(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".markdown") || lower.endsWith(".mdc");
}

function hasNonInstructionFileExtension(target: string): boolean {
  const leaf = target.split("/").pop() ?? target;
  const match = NON_MD_EXT_RE.exec(leaf);
  const ext = match?.[1]?.toLowerCase();
  return ext !== undefined && ext !== "md" && ext !== "markdown" && ext !== "mdc";
}

function classifyInstructionFile(
  sourcePath: string,
  explicitDefaultType: string | undefined,
): ClassifiedInstructionFile {
  const normalized = sourcePath.replaceAll("\\", "/").replace(/^\/+/, "");
  const lower = normalized.toLowerCase();
  const segments = normalized.split("/");
  const fileName = segments[segments.length - 1] ?? normalized;
  const lowerFileName = fileName.toLowerCase();
  const dirSegments = segments.slice(0, -1);

  if (lower === ".cursorrules") {
    return {
      desiredId: "cursor-rules/cursorrules",
      defaultType: explicitDefaultType ?? DEFAULT_GUIDELINE_TYPE,
      semanticTags: ["agent-instructions", "cursor-rules"],
      fallbackTitle: "Cursor Rules",
    };
  }

  if (lower === ".github/copilot-instructions.md" || lower === "copilot-instructions.md") {
    return {
      desiredId: "copilot-instructions",
      defaultType: explicitDefaultType ?? DEFAULT_GUIDELINE_TYPE,
      semanticTags: ["agent-instructions", "copilot"],
      fallbackTitle: "Copilot Instructions",
    };
  }

  if (lower.startsWith(".cursor/rules/")) {
    const rest = stripInstructionExt(normalized.slice(".cursor/rules/".length));
    const restSegments = rest.split("/").filter((s) => s !== "");
    const leaf = restSegments[restSegments.length - 1] ?? "rule";
    return {
      desiredId: slugifyPath(["cursor-rules", ...restSegments]),
      defaultType: explicitDefaultType ?? DEFAULT_GUIDELINE_TYPE,
      semanticTags: ["agent-instructions", "cursor-rules"],
      fallbackTitle: leaf,
    };
  }

  if (lowerFileName.endsWith(".mdc")) {
    const rest = stripInstructionExt(normalized);
    const restSegments = rest.split("/").filter((s) => s !== "");
    const leaf = restSegments[restSegments.length - 1] ?? "rule";
    return {
      desiredId: slugifyPath(["cursor-rules", ...restSegments]),
      defaultType: explicitDefaultType ?? DEFAULT_GUIDELINE_TYPE,
      semanticTags: ["agent-instructions", "cursor-rules"],
      fallbackTitle: leaf,
    };
  }

  if (lowerFileName === "claude.md") {
    return {
      desiredId: slugifyPath([...dirSegments, "claude-md"]),
      defaultType: explicitDefaultType ?? DEFAULT_GUIDELINE_TYPE,
      semanticTags: ["agent-instructions", "claude"],
      fallbackTitle: dirSegments.length > 0 ? `${dirSegments.join("/")} CLAUDE.md` : "CLAUDE.md",
    };
  }

  if (lowerFileName === "agents.md") {
    return {
      desiredId: slugifyPath([...dirSegments, "agents-md"]),
      defaultType: explicitDefaultType ?? DEFAULT_GUIDELINE_TYPE,
      semanticTags: ["agent-instructions", "agents"],
      fallbackTitle: dirSegments.length > 0 ? `${dirSegments.join("/")} AGENTS.md` : "AGENTS.md",
    };
  }

  if (lowerFileName === "readme.md") {
    return {
      desiredId: slugifyPath([...dirSegments, "readme"]),
      defaultType: explicitDefaultType ?? DEFAULT_CONCEPT_TYPE,
      semanticTags: ["readme"],
      fallbackTitle: dirSegments.length > 0 ? `${dirSegments.join("/")} README` : "README",
    };
  }

  const stripped = stripInstructionExt(normalized);
  const leaf = stripped.split("/").pop() ?? stripped;
  return {
    desiredId: slugifyPath(stripped.split("/")),
    defaultType: explicitDefaultType ?? DEFAULT_GUIDELINE_TYPE,
    semanticTags: ["agent-instructions"],
    fallbackTitle: leaf || fileName,
  };
}

function splitYamlFrontmatter(text: string): { yaml: string; body: string } | undefined {
  const lines = text.split("\n");
  if (stripTrailingCr(lines[0] ?? "").trimEnd() !== "---") return undefined;
  for (let i = 1; i < lines.length; i++) {
    const line = stripTrailingCr(lines[i] ?? "").trimEnd();
    if (line === "---" || line === "...") {
      let body = lines.slice(i + 1).join("\n");
      if (body.startsWith("\r\n")) body = body.slice(2);
      else if (body.startsWith("\n")) body = body.slice(1);
      const yaml = lines
        .slice(1, i)
        .map((l) => stripTrailingCr(l))
        .join("\n");
      return { yaml, body };
    }
  }
  return undefined;
}

function extractLeadingH1(body: string): { title?: string; body: string } {
  const normalized = body.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  let idx = 0;
  while (idx < lines.length && (lines[idx] ?? "").trim() === "") idx++;
  const first = lines[idx] ?? "";
  if (first.startsWith("#") && first.length >= 2 && (first[1] === " " || first[1] === "\t")) {
    let end = first.length;
    while (end > 1 && first[end - 1] === "#") end--;
    const candidate = first.slice(1, end).trim();
    if (candidate !== "") {
      idx++;
      while (idx < lines.length && (lines[idx] ?? "").trim() === "") idx++;
      return { title: candidate, body: lines.slice(idx).join("\n") };
    }
  }
  return { body };
}

function parseTagValue(raw: unknown): string[] {
  const out: string[] = [];
  const pushClean = (value: string) => {
    const cleaned = value.trim().replace(/^#+/, "").trim();
    if (cleaned !== "") out.push(cleaned);
  };
  if (typeof raw === "string") {
    for (const part of raw.split(/[,\s]+/)) pushClean(part);
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") pushClean(item);
      else if (typeof item === "number" || typeof item === "boolean") pushClean(String(item));
    }
  }
  return out;
}

function parseAliasValue(raw: unknown): string[] {
  const out: string[] = [];
  if (typeof raw === "string") {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (trimmed !== "") out.push(trimmed);
    }
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && item.trim() !== "") out.push(item.trim());
    }
  }
  return out;
}

function dedupePreserveOrder(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

function parseInstructionFile(
  text: string,
  info: ClassifiedInstructionFile,
  sourcePath: string,
  warnings: ImportWarning[],
): { doc: ConceptDocument & { type: string }; aliases: string[]; rawBody: string } {
  const split = splitYamlFrontmatter(text);
  if (!split) {
    const h1 = extractLeadingH1(text);
    return {
      doc: {
        type: info.defaultType,
        title: h1.title ?? info.fallbackTitle,
        tags: [...info.semanticTags],
        extra: {},
        body: h1.body,
      },
      aliases: [],
      rawBody: h1.body,
    };
  }

  let data: unknown;
  try {
    data = parse(split.yaml);
  } catch (error) {
    warnings.push({
      code: "INVALID_FRONTMATTER",
      path: sourcePath,
      message: `Invalid YAML frontmatter, kept as body: ${(error as Error).message}`,
    });
    const h1 = extractLeadingH1(text);
    return {
      doc: {
        type: info.defaultType,
        title: h1.title ?? info.fallbackTitle,
        tags: [...info.semanticTags],
        extra: {},
        body: h1.body,
      },
      aliases: [],
      rawBody: h1.body,
    };
  }

  if (data === null || data === undefined) data = {};
  if (!isPlainObject(data)) {
    warnings.push({
      code: "INVALID_FRONTMATTER",
      path: sourcePath,
      message: "Frontmatter is not a mapping, kept as body",
    });
    const h1 = extractLeadingH1(text);
    return {
      doc: {
        type: info.defaultType,
        title: h1.title ?? info.fallbackTitle,
        tags: [...info.semanticTags],
        extra: {},
        body: h1.body,
      },
      aliases: [],
      rawBody: h1.body,
    };
  }

  const tags: string[] = [];
  const aliases: string[] = [];
  const extra: Record<string, unknown> = {};
  const doc: ConceptDocument & { type: string } = {
    type: info.defaultType,
    tags,
    extra,
    body: split.body,
  };

  for (const [key, value] of Object.entries(data)) {
    if (key === "type") {
      if (typeof value === "string" && value.trim() !== "") doc.type = value;
      else if (typeof value === "number" || typeof value === "boolean") doc.type = String(value);
      else extra[key] = value;
    } else if (key === "title" && typeof value === "string") {
      doc.title = value;
    } else if (key === "description" && typeof value === "string") {
      doc.description = value;
    } else if (key === "resource" && typeof value === "string") {
      doc.resource = value;
    } else if (key === "timestamp" && typeof value === "string") {
      doc.timestamp = value;
    } else if (key === "tags" || key === "tag") {
      for (const t of parseTagValue(value)) tags.push(t);
    } else if (key === "aliases" || key === "alias") {
      for (const a of parseAliasValue(value)) aliases.push(a);
      extra[key] = value;
    } else if (key === "loredesk" && isPlainObject(value)) {
      doc.loredesk = value;
    } else if (key === "task" && isPlainObject(value)) {
      doc.task = value;
    } else if (key === "project" && isPlainObject(value)) {
      doc.project = value;
    } else {
      // Preserves `.mdc` keys such as `globs` and `alwaysApply` alongside any custom keys.
      extra[key] = value;
    }
  }

  let body = split.body;
  if (doc.title === undefined && !Object.hasOwn(extra, "title")) {
    const h1 = extractLeadingH1(body);
    doc.title = h1.title ?? info.fallbackTitle;
    body = h1.body;
  }
  doc.tags = dedupePreserveOrder([...info.semanticTags, ...tags]);
  doc.body = body;
  return { doc, aliases, rawBody: body };
}

/**
 * Converts repository agent instruction files (`CLAUDE.md`, `AGENTS.md`, `README.md`,
 * `.cursor/rules/**\/*.{mdc,md}`, `.cursorrules`, `.github/copilot-instructions.md`)
 * into OKF `BundleFile[]` entries with clean concept IDs, semantic tags, preserved
 * frontmatter, resolved links, safe HTML/URL sanitization, and provenance metadata.
 */
export function convertAgentsMd(
  sourceFiles: readonly SourceFile[],
  options: ConvertOptions = {},
): ConverterResult {
  const explicitDefaultType =
    options.defaultType !== undefined && options.defaultType.trim() !== ""
      ? options.defaultType.trim()
      : undefined;
  const importedAt = options.importedAt ?? new Date().toISOString();
  const skipped: SkippedSourceItem[] = [];
  const warnings: ImportWarning[] = [];

  const sortedFiles = [...sourceFiles].sort((a, b) => compareStrings(a.path, b.path));
  const classifiedByPath = new Map<string, ClassifiedInstructionFile>();

  const desired = sortedFiles.map((file) => {
    const info = classifyInstructionFile(file.path, explicitDefaultType);
    classifiedByPath.set(file.path, info);
    return { sourcePath: file.path, desiredId: info.desiredId };
  });

  const allocated = allocateConceptIds(desired);
  for (const w of allocated.warnings) warnings.push(w);

  const notes: AgentsMdNote[] = [];
  for (const file of sortedFiles) {
    const conceptId = allocated.idBySourcePath.get(file.path);
    const info = classifiedByPath.get(file.path);
    if (!conceptId || !info) continue;
    const relWithoutExt = stripInstructionExt(file.path);
    const segments = relWithoutExt.split("/");
    const basename = segments[segments.length - 1] ?? relWithoutExt;
    const dir = segments.slice(0, -1).join("/");
    const text = decodeUtf8(file.bytes);
    const parsed = parseInstructionFile(text, info, file.path, warnings);
    parsed.doc.extra.provenance = buildProvenance({
      source: "agents-md",
      sourceKey: `agents-md:${file.path}`,
      sourcePath: file.path,
      importedAt,
      sourceHash: sha256Prefixed(file.bytes),
    });
    notes.push({
      sourcePath: file.path,
      relWithoutExt,
      dir,
      basename,
      conceptId,
      doc: parsed.doc,
      aliases: parsed.aliases,
      rawBody: parsed.rawBody,
    });
  }

  const byExactPath = new Map<string, AgentsMdNote>();
  const bySourcePathLower = new Map<string, AgentsMdNote>();
  const byBasename = new Map<string, AgentsMdNote[]>();
  const byAlias = new Map<string, AgentsMdNote[]>();

  for (const note of notes) {
    byExactPath.set(note.relWithoutExt.toLowerCase(), note);
    bySourcePathLower.set(note.sourcePath.toLowerCase(), note);
    const baseKey = note.basename.toLowerCase();
    const baseList = byBasename.get(baseKey);
    if (baseList) baseList.push(note);
    else byBasename.set(baseKey, [note]);

    for (const alias of note.aliases) {
      const aliasKey = alias.toLowerCase();
      const aliasList = byAlias.get(aliasKey);
      if (aliasList) aliasList.push(note);
      else byAlias.set(aliasKey, [note]);
    }
  }

  const pickCandidate = (
    candidates: readonly AgentsMdNote[] | undefined,
    fromDir: string,
  ): AgentsMdNote | undefined => {
    if (!candidates || candidates.length === 0) return undefined;
    if (candidates.length === 1) return candidates[0];
    const sameDir = candidates.find((c) => c.dir === fromDir);
    return sameDir ?? candidates[0];
  };

  const resolveNoteTarget = (
    rawTarget: string,
    fromNote: AgentsMdNote,
  ): AgentsMdNote | undefined => {
    const normalized = rawTarget.replaceAll("\\", "/").replace(/^\/+/, "");
    const withoutExt = stripInstructionExt(normalized);

    const exactSource = bySourcePathLower.get(normalized.toLowerCase());
    if (exactSource) return exactSource;

    const exactRoot = byExactPath.get(withoutExt.toLowerCase());
    if (exactRoot) return exactRoot;

    const resolvedRel = resolveRelativePosixPath(fromNote.sourcePath, withoutExt);
    if (resolvedRel !== null) {
      const match = byExactPath.get(resolvedRel.toLowerCase());
      if (match) return match;
    }
    if (fromNote.dir !== "") {
      const exactSibling = byExactPath.get(`${fromNote.dir}/${withoutExt}`.toLowerCase());
      if (exactSibling) return exactSibling;
    }

    const leaf = withoutExt.split("/").pop() ?? withoutExt;
    const baseMatch = pickCandidate(byBasename.get(leaf.toLowerCase()), fromNote.dir);
    if (baseMatch) return baseMatch;

    return pickCandidate(byAlias.get(withoutExt.toLowerCase()), fromNote.dir);
  };

  const files: BundleFile[] = [];

  for (const note of notes) {
    const rewrittenBody = transformOutsideCode(note.rawBody, (segment) => {
      let out = stripDangerousHtmlInMarkdown(stripUnsafeMarkdownLinks(segment));

      out = out.replace(
        WIKILINK_RE,
        (full, _bang: string, inner: string, offset: number, src: string) => {
          if (offset > 0 && src[offset - 1] === "\\") return full;
          const pipeIdx = inner.indexOf("|");
          const rawTarget = (pipeIdx === -1 ? inner : inner.slice(0, pipeIdx)).trim();
          const customLabel = pipeIdx === -1 ? undefined : inner.slice(pipeIdx + 1).trim();

          const hashIdx = rawTarget.indexOf("#");
          const targetPart = (hashIdx === -1 ? rawTarget : rawTarget.slice(0, hashIdx)).trim();
          const headingPart = hashIdx === -1 ? undefined : rawTarget.slice(hashIdx + 1).trim();

          if (targetPart === "" && headingPart) {
            const anchor = slugifySegment(headingPart);
            return formatMarkdownLink(customLabel || headingPart, `#${anchor}`);
          }
          if (targetPart === "") return full;

          if (hasNonInstructionFileExtension(targetPart)) {
            return attachmentPlaceholder(targetPart);
          }

          const matched = resolveNoteTarget(targetPart, note);
          const displayTarget = stripInstructionExt(targetPart).split("/").pop() ?? targetPart;
          const defaultLabel = headingPart ? `${displayTarget} > ${headingPart}` : displayTarget;
          const label = customLabel && customLabel !== "" ? customLabel : defaultLabel;
          const anchor = headingPart ? slugifySegment(headingPart) : undefined;

          if (matched) {
            return formatMarkdownLink(
              label,
              relativeConceptLink(note.conceptId, matched.conceptId, anchor),
            );
          }

          const fallbackId = slugifyPath(stripInstructionExt(targetPart).split("/"));
          return formatMarkdownLink(label, relativeConceptLink(note.conceptId, fallbackId, anchor));
        },
      );

      out = rewriteMarkdownLinksLinear(out, ({ full, bang, label, url, titleSuffix }) => {
        const schemeKind = classifyUrlScheme(url, { isImage: bang === "!" });
        if (schemeKind === "unsafe") return label;
        if (schemeKind === "safe-external") return full;
        if (url === "" || url.startsWith("#")) return full;

        const hashIdx = url.indexOf("#");
        const pathOnly = stripQuery(hashIdx === -1 ? url : url.slice(0, hashIdx));
        const fragment = hashIdx === -1 ? undefined : url.slice(hashIdx + 1);
        const decoded = safeDecodeUriComponent(pathOnly);

        if (bang === "!") {
          return attachmentPlaceholder(decoded);
        }

        const resolvedSource = resolveRelativePosixPath(note.sourcePath, decoded);
        if (resolvedSource !== null) {
          const direct =
            bySourcePathLower.get(resolvedSource.toLowerCase()) ??
            byExactPath.get(stripInstructionExt(resolvedSource).toLowerCase());
          if (direct) {
            return formatMarkdownLink(
              label || direct.basename,
              relativeConceptLink(note.conceptId, direct.conceptId, fragment),
            );
          }
        }

        if (isInstructionLinkExt(decoded) || !hasNonInstructionFileExtension(decoded)) {
          const matched = resolveNoteTarget(decoded, note);
          if (matched) {
            return formatMarkdownLink(
              label || matched.basename,
              relativeConceptLink(note.conceptId, matched.conceptId, fragment),
            );
          }
        }

        if (isInstructionLinkExt(decoded)) {
          const fallbackTarget = resolvedSource ?? decoded.replace(/^(\.\.?\/)+/, "");
          const fallbackId = slugifyPath(stripInstructionExt(fallbackTarget).split("/"));
          return formatMarkdownLink(
            label || decoded,
            relativeConceptLink(note.conceptId, fallbackId, fragment),
          );
        }

        return `${bang}[${label}](${url}${titleSuffix})`;
      });

      return out;
    });

    note.doc.body = rewrittenBody;
    files.push({
      path: `${note.conceptId}.md`,
      content: serializeConceptFile(note.doc),
    });
  }

  skipped.sort((a, b) => compareStrings(a.path, b.path));
  return { files, skipped, warnings };
}
