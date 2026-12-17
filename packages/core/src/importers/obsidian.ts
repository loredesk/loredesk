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
  safeDecodeUriComponent,
  slugifyPath,
  slugifySegment,
  stripDangerousHtmlInMarkdown,
  transformOutsideCode,
} from "./common.js";
import type { ConverterResult, ConvertOptions, SkippedSourceItem, SourceFile } from "./types.js";

const ATTACHMENT_REASON = "attachment (binary files are not imported)";
const CANVAS_REASON = "Obsidian .canvas file is not imported";

const NON_MD_EXT_RE = /\.([a-z0-9]{1,8})$/i;
const WIKILINK_RE = /(!?)\[\[([^[\]\r\n]+)\]\]/g;
const MD_LINK_RE = /(!?)\[([^\]]*)\]\(([^)\r\n]+)\)/g;
const INLINE_TAG_RE = /(^|[\s(,;:])#([A-Za-z0-9_\p{L}][A-Za-z0-9_\-/\p{L}]*)/gu;

interface ObsidianNote {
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

function splitYamlFrontmatter(text: string): { yaml: string; body: string } | undefined {
  const lines = text.split("\n");
  if (lines[0]?.replace(/\r$/, "").trimEnd() !== "---") return undefined;
  for (let i = 1; i < lines.length; i++) {
    const line = (lines[i] ?? "").replace(/\r$/, "").trimEnd();
    if (line === "---" || line === "...") {
      let body = lines.slice(i + 1).join("\n");
      if (body.startsWith("\r\n")) body = body.slice(2);
      else if (body.startsWith("\n")) body = body.slice(1);
      const yaml = lines
        .slice(1, i)
        .map((l) => l.replace(/\r$/, ""))
        .join("\n");
      return { yaml, body };
    }
  }
  return undefined;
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

function parseObsidianNoteFrontmatter(
  text: string,
  fallbackTitle: string,
  defaultType: string,
  sourcePath: string,
  warnings: ImportWarning[],
): { doc: ConceptDocument & { type: string }; aliases: string[]; rawBody: string } {
  const split = splitYamlFrontmatter(text);
  if (!split) {
    // ASSUMPTION: Obsidian notes without frontmatter `title` derive `title` from the
    // note filename (without `.md`) so human-readable casing and spaces are preserved.
    return {
      doc: { type: defaultType, title: fallbackTitle, tags: [], extra: {}, body: text },
      aliases: [],
      rawBody: text,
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
    return {
      doc: { type: defaultType, title: fallbackTitle, tags: [], extra: {}, body: text },
      aliases: [],
      rawBody: text,
    };
  }

  if (data === null || data === undefined) data = {};
  if (!isPlainObject(data)) {
    warnings.push({
      code: "INVALID_FRONTMATTER",
      path: sourcePath,
      message: "Frontmatter is not a mapping, kept as body",
    });
    return {
      doc: { type: defaultType, title: fallbackTitle, tags: [], extra: {}, body: text },
      aliases: [],
      rawBody: text,
    };
  }

  const tags: string[] = [];
  const aliases: string[] = [];
  const extra: Record<string, unknown> = {};
  const doc: ConceptDocument & { type: string } = {
    type: defaultType,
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
      tags.push(...parseTagValue(value));
    } else if (key === "aliases" || key === "alias") {
      aliases.push(...parseAliasValue(value));
      extra[key] = value;
    } else if (key === "loredesk" && isPlainObject(value)) {
      doc.loredesk = value;
    } else if (key === "task" && isPlainObject(value)) {
      doc.task = value;
    } else if (key === "project" && isPlainObject(value)) {
      doc.project = value;
    } else {
      extra[key] = value;
    }
  }

  if (doc.title === undefined && !Object.hasOwn(extra, "title")) {
    doc.title = fallbackTitle;
  }
  doc.tags = dedupePreserveOrder(tags);
  return { doc, aliases, rawBody: split.body };
}

function extractInlineTags(text: string): string[] {
  const found: string[] = [];
  transformOutsideCode(text, (segment) => {
    // Mask wikilinks, Markdown links/images, and bare URLs so `#anchor` fragments are not tagged.
    const masked = segment
      .replace(WIKILINK_RE, " ")
      .replace(MD_LINK_RE, " ")
      .replace(/https?:\/\/\S+/gi, " ");
    for (const match of masked.matchAll(INLINE_TAG_RE)) {
      const candidate = match[2];
      // Obsidian ignores pure numeric hashes such as `#123`.
      if (candidate !== undefined && !/^\d+$/.test(candidate)) {
        found.push(candidate);
      }
    }
    return segment;
  });
  return found;
}

function parseLinkDestination(rawDest: string): { url: string; titleSuffix: string } {
  const trimmed = rawDest.trim();
  if (trimmed.startsWith("<")) {
    const close = trimmed.indexOf(">");
    if (close !== -1) {
      return {
        url: trimmed.slice(1, close).trim(),
        titleSuffix: trimmed.slice(close + 1),
      };
    }
  }
  const spaceIdx = trimmed.search(/\s/);
  if (spaceIdx === -1) return { url: trimmed, titleSuffix: "" };
  return {
    url: trimmed.slice(0, spaceIdx),
    titleSuffix: trimmed.slice(spaceIdx),
  };
}

function hasNonMdFileExtension(target: string): boolean {
  const leaf = target.split("/").pop() ?? target;
  const match = NON_MD_EXT_RE.exec(leaf);
  return match?.[1] !== undefined && match[1].toLowerCase() !== "md";
}

/**
 * Converts an Obsidian vault (from a local folder or `.zip` archive) into OKF
 * `BundleFile[]` entries with preserved frontmatter, inline/YAML tags, and
 * Obsidian-resolved wikilinks.
 */
export function convertObsidian(
  sourceFiles: readonly SourceFile[],
  options: ConvertOptions = {},
): ConverterResult {
  const defaultType = (options.defaultType ?? DEFAULT_CONCEPT_TYPE).trim() || DEFAULT_CONCEPT_TYPE;
  const skipped: SkippedSourceItem[] = [];
  const warnings: ImportWarning[] = [];

  const mdFiles: SourceFile[] = [];
  const attachmentPaths = new Set<string>();
  const attachmentBasenames = new Set<string>();

  for (const file of sourceFiles) {
    const lower = file.path.toLowerCase();
    if (lower.endsWith(".md")) {
      mdFiles.push(file);
    } else if (lower.endsWith(".canvas")) {
      skipped.push({ path: file.path, reason: CANVAS_REASON });
    } else {
      skipped.push({ path: file.path, reason: ATTACHMENT_REASON });
      attachmentPaths.add(lower);
      const base = lower.split("/").pop();
      if (base) attachmentBasenames.add(base);
    }
  }

  const desired = mdFiles.map((file) => {
    const withoutExt = file.path.slice(0, -3);
    return {
      sourcePath: file.path,
      desiredId: slugifyPath(withoutExt.split("/")),
    };
  });
  const allocated = allocateConceptIds(desired);
  warnings.push(...allocated.warnings);

  const notes: ObsidianNote[] = [];
  for (const file of [...mdFiles].sort((a, b) => compareStrings(a.path, b.path))) {
    const conceptId = allocated.idBySourcePath.get(file.path);
    if (!conceptId) continue;
    const relWithoutExt = file.path.slice(0, -3);
    const segments = relWithoutExt.split("/");
    const basename = segments[segments.length - 1] ?? relWithoutExt;
    const dir = segments.slice(0, -1).join("/");
    const text = decodeUtf8(file.bytes);
    const parsed = parseObsidianNoteFrontmatter(text, basename, defaultType, file.path, warnings);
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

  // Build Obsidian-style resolution indexes: exact path -> basename -> alias (all case-insensitive).
  const byExactPath = new Map<string, ObsidianNote>();
  const byBasename = new Map<string, ObsidianNote[]>();
  const byAlias = new Map<string, ObsidianNote[]>();

  for (const note of notes) {
    byExactPath.set(note.relWithoutExt.toLowerCase(), note);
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
    candidates: readonly ObsidianNote[] | undefined,
    fromDir: string,
  ): ObsidianNote | undefined => {
    if (!candidates || candidates.length === 0) return undefined;
    if (candidates.length === 1) return candidates[0];
    const sameDir = candidates.find((c) => c.dir === fromDir);
    return sameDir ?? candidates[0];
  };

  const resolveNoteTarget = (
    rawTarget: string,
    fromNote: ObsidianNote,
  ): ObsidianNote | undefined => {
    const normalized = rawTarget.replaceAll("\\", "/").replace(/^\/+/, "");
    const withoutMd = normalized.toLowerCase().endsWith(".md")
      ? normalized.slice(0, -3)
      : normalized;

    // 1. Exact path match (relative to current folder first if relative prefix, then vault root).
    if (withoutMd.startsWith("./") || withoutMd.startsWith("../")) {
      const resolved = resolveRelativePosixPath(fromNote.sourcePath, withoutMd);
      if (resolved !== null) {
        const match = byExactPath.get(resolved.toLowerCase());
        if (match) return match;
      }
    }
    const exactRoot = byExactPath.get(withoutMd.toLowerCase());
    if (exactRoot) return exactRoot;
    if (fromNote.dir !== "") {
      const exactSibling = byExactPath.get(`${fromNote.dir}/${withoutMd}`.toLowerCase());
      if (exactSibling) return exactSibling;
    }

    // 2. Basename match.
    const leaf = withoutMd.split("/").pop() ?? withoutMd;
    const baseMatch = pickCandidate(byBasename.get(leaf.toLowerCase()), fromNote.dir);
    if (baseMatch) return baseMatch;

    // 3. Alias match.
    return pickCandidate(byAlias.get(withoutMd.toLowerCase()), fromNote.dir);
  };

  const isAttachmentTarget = (rawTarget: string, fromNote: ObsidianNote): boolean => {
    const normalized = rawTarget.replaceAll("\\", "/").replace(/^\/+/, "");
    const lower = normalized.toLowerCase();
    if (attachmentPaths.has(lower)) return true;
    const rel = resolveRelativePosixPath(fromNote.sourcePath, normalized);
    if (rel !== null && attachmentPaths.has(rel.toLowerCase())) return true;
    const leaf = lower.split("/").pop() ?? lower;
    if (attachmentBasenames.has(leaf)) return true;
    return hasNonMdFileExtension(normalized);
  };

  const files: BundleFile[] = [];

  for (const note of notes) {
    const inlineTags = extractInlineTags(note.rawBody);
    note.doc.tags = dedupePreserveOrder([...note.doc.tags, ...inlineTags]);

    const rewrittenBody = transformOutsideCode(note.rawBody, (segment) => {
      let out = stripDangerousHtmlInMarkdown(segment);

      // Rewrite Obsidian wikilinks & note/attachment embeds.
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

          if (isAttachmentTarget(targetPart, note)) {
            return attachmentPlaceholder(targetPart);
          }

          const matched = resolveNoteTarget(targetPart, note);
          const displayTarget = targetPart.replace(/\.md$/i, "").split("/").pop() ?? targetPart;
          const defaultLabel = headingPart ? `${displayTarget} > ${headingPart}` : displayTarget;
          const label = customLabel && customLabel !== "" ? customLabel : defaultLabel;
          const anchor = headingPart ? slugifySegment(headingPart) : undefined;

          if (matched) {
            const href = relativeConceptLink(note.conceptId, matched.conceptId, anchor);
            return formatMarkdownLink(label, href);
          }

          // Unresolved wikilinks emit a relative `.md` link to the slugged target so
          // `importFiles` reports a BROKEN_LINK warning without failing the import.
          const fallbackId = slugifyPath(targetPart.replace(/\.md$/i, "").split("/"));
          const href = relativeConceptLink(note.conceptId, fallbackId, anchor);
          return formatMarkdownLink(label, href);
        },
      );

      // Rewrite standard Markdown links and images (relative paths + strip unsafe URL schemes).
      out = out.replace(MD_LINK_RE, (_full, bang: string, label: string, rawDest: string) => {
        const { url, titleSuffix } = parseLinkDestination(rawDest);
        const schemeKind = classifyUrlScheme(url);
        if (schemeKind === "unsafe") {
          return label;
        }
        if (schemeKind === "safe-external") {
          return `${bang}[${label}](${rawDest})`;
        }
        if (url === "" || url.startsWith("#")) {
          return `${bang}[${label}](${rawDest})`;
        }

        const hashIdx = url.indexOf("#");
        const pathOnly = (hashIdx === -1 ? url : url.slice(0, hashIdx)).replace(/\?.*$/, "");
        const fragment = hashIdx === -1 ? undefined : url.slice(hashIdx + 1);
        const decoded = safeDecodeUriComponent(pathOnly);

        if (bang === "!") {
          return attachmentPlaceholder(decoded);
        }

        const resolvedSource = resolveRelativePosixPath(note.sourcePath, decoded);
        if (resolvedSource !== null) {
          const directId = allocated.idBySourcePath.get(resolvedSource);
          if (directId) {
            return formatMarkdownLink(
              label || decoded,
              relativeConceptLink(note.conceptId, directId, fragment),
            );
          }
          const resolvedWithoutMd = resolvedSource.toLowerCase().endsWith(".md")
            ? resolvedSource.slice(0, -3)
            : resolvedSource;
          const byPath = byExactPath.get(resolvedWithoutMd.toLowerCase());
          if (byPath) {
            return formatMarkdownLink(
              label || byPath.basename,
              relativeConceptLink(note.conceptId, byPath.conceptId, fragment),
            );
          }
          if (attachmentPaths.has(resolvedSource.toLowerCase())) {
            return attachmentPlaceholder(decoded);
          }
          if (resolvedSource.toLowerCase().endsWith(".md")) {
            const fallbackId = slugifyPath(resolvedWithoutMd.split("/"));
            return formatMarkdownLink(
              label || decoded,
              relativeConceptLink(note.conceptId, fallbackId, fragment),
            );
          }
        }

        if (hasNonMdFileExtension(decoded)) {
          return attachmentPlaceholder(decoded);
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
