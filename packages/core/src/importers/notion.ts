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
  stripDangerousHtmlInMarkdown,
  stripQuery,
  stripUnsafeMarkdownLinks,
  transformOutsideCode,
} from "./common.js";
import { MAX_CSV_CELLS, parseCsvBounded, sanitizeCsvTableCell } from "./csv.js";
import { buildProvenance, sha256Prefixed } from "./provenance.js";
import type { ConverterResult, ConvertOptions, SkippedSourceItem, SourceFile } from "./types.js";

const ATTACHMENT_REASON = "attachment (binary files are not imported)";
const HTML_EXPORT_REASON = "Notion HTML export is not supported, export as Markdown & CSV";
const SUPERSEDED_CSV_REASON = "superseded by _all.csv variant";

const PROPERTY_LINE_RE = /^([A-Za-z0-9][A-Za-z0-9 _\-/.]{0,60}):[ \t]+(.+)$/;
const URL_SCHEMES = new Set(["http", "https", "mailto", "ftp", "file"]);

function isWhitespaceChar(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v";
}

function isNotionSeparatorChar(ch: string | undefined): boolean {
  return isWhitespaceChar(ch) || ch === "_" || ch === "-";
}

function isHexCharCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

/**
 * Strips Notion's trailing 32-char hex identifier preceded by whitespace, `_`, or `-`
 * from a file or folder name without regex (never strips bare 32-hex names).
 */
export function stripNotionIdSuffix(name: string): { clean: string; notionId?: string } {
  if (name.length >= 34) {
    const hexStart = name.length - 32;
    let allHex = true;
    for (let i = hexStart; i < name.length; i++) {
      if (!isHexCharCode(name.charCodeAt(i))) {
        allHex = false;
        break;
      }
    }
    if (allHex && isNotionSeparatorChar(name[hexStart - 1])) {
      let sepStart = hexStart - 1;
      while (sepStart > 0 && isNotionSeparatorChar(name[sepStart - 1])) sepStart--;
      const prefix = name.slice(0, sepStart).trim();
      const notionId = name.slice(hexStart).toLowerCase();
      if (prefix !== "") {
        return { clean: prefix, notionId };
      }
    }
  }
  return { clean: name.trim() };
}

function stripCsvStem(pathWithoutExt: string): { baseStem: string; isAll: boolean } {
  if (pathWithoutExt.toLowerCase().endsWith("_all")) {
    return { baseStem: pathWithoutExt.slice(0, -4), isAll: true };
  }
  return { baseStem: pathWithoutExt, isAll: false };
}

/**
 * Strips a single top-level wrapper folder (e.g. `Export-<uuid>/` or a zipped outer
 * directory) when every file sits inside it and the folder itself is not a Notion
 * page/database folder (no 32-hex suffix).
 */
function stripWrapperDir(files: readonly SourceFile[]): {
  normalized: { origPath: string; relPath: string; bytes: Uint8Array }[];
} {
  if (files.length === 0) return { normalized: [] };
  const firstSegments = new Set(files.map((f) => f.path.split("/")[0] ?? ""));
  const allNested = files.every((f) => f.path.includes("/"));
  if (allNested && firstSegments.size === 1) {
    const rootDir = [...firstSegments][0] ?? "";
    // ASSUMPTION: Notion page/database child folders always carry a 32-hex id suffix, so
    // a single top-level directory without one wrapping 100% of files is an export container.
    if (stripNotionIdSuffix(rootDir).notionId === undefined) {
      const prefix = `${rootDir}/`;
      return {
        normalized: files.map((f) => ({
          origPath: f.path,
          relPath: f.path.slice(prefix.length),
          bytes: f.bytes,
        })),
      };
    }
  }
  return {
    normalized: files.map((f) => ({ origPath: f.path, relPath: f.path, bytes: f.bytes })),
  };
}

interface ParsedNotionPage {
  title: string;
  tags: string[];
  notionProps: Record<string, string>;
  body: string;
}

function parseLeadingH1(line: string): string | undefined {
  if (!line.startsWith("#") || line.length < 2 || !isWhitespaceChar(line[1])) return undefined;
  let end = line.length;
  while (end > 1 && line[end - 1] === "#") end--;
  const candidate = line.slice(1, end).trim();
  return candidate !== "" ? candidate : undefined;
}

function extractNotionTitleAndProperties(
  rawMarkdown: string,
  fallbackTitle: string,
): ParsedNotionPage {
  const lines = rawMarkdown.replace(/\r\n?/g, "\n").split("\n");
  let idx = 0;

  while (idx < lines.length && (lines[idx] ?? "").trim() === "") idx++;

  let title = fallbackTitle;
  const firstLine = lines[idx] ?? "";
  const h1Title = parseLeadingH1(firstLine);
  if (h1Title !== undefined) {
    title = h1Title;
    idx++;
    while (idx < lines.length && (lines[idx] ?? "").trim() === "") idx++;
  }

  // Notion database row pages place a contiguous `Key: Value` property block right after `# Title`.
  const blockStart = idx;
  const candidateProps: [string, string][] = [];
  let blockEnd = idx;
  let allLookLikeProps = true;

  while (blockEnd < lines.length) {
    const line = lines[blockEnd] ?? "";
    if (line.trim() === "") break;
    const match = PROPERTY_LINE_RE.exec(line);
    if (!match?.[1] || !match[2]) {
      allLookLikeProps = false;
      break;
    }
    const key = match[1].trim();
    const val = match[2].trim();
    if (URL_SCHEMES.has(key.toLowerCase()) && val.startsWith("//")) {
      allLookLikeProps = false;
      break;
    }
    candidateProps.push([key, val]);
    blockEnd++;
  }

  const tags: string[] = [];
  const seenTags = new Set<string>();
  const notionProps: Record<string, string> = {};

  if (allLookLikeProps && candidateProps.length > 0 && h1Title !== undefined) {
    for (const [key, value] of candidateProps) {
      if (key.toLowerCase() === "tags" || key.toLowerCase() === "tag") {
        for (const part of value.split(",")) {
          const clean = part.trim().replace(/^#+/, "").trim();
          if (clean !== "" && !seenTags.has(clean)) {
            seenTags.add(clean);
            tags.push(clean);
          }
        }
      } else {
        notionProps[key] = value;
      }
    }
    idx = blockEnd;
    while (idx < lines.length && (lines[idx] ?? "").trim() === "") idx++;
  } else {
    idx = blockStart;
  }

  const body = lines.slice(idx).join("\n");
  return { title, tags, notionProps, body };
}

function desiredNotionConceptId(relPathWithoutExt: string): string {
  const segments = relPathWithoutExt.split("/").map((seg) => stripNotionIdSuffix(seg).clean);
  return slugifyPath(segments);
}

/**
 * Converts a Notion "Markdown & CSV" export (folder or `.zip`, including nested
 * `Export-...-Part-1.zip` archives already unpacked by `readSource`) into OKF
 * `BundleFile[]` entries with cleaned ids, preserved cross-page links, database
 * Markdown tables, and row property metadata.
 */
export function convertNotion(
  sourceFiles: readonly SourceFile[],
  options: ConvertOptions = {},
): ConverterResult {
  const defaultType = (options.defaultType ?? DEFAULT_CONCEPT_TYPE).trim() || DEFAULT_CONCEPT_TYPE;
  const importedAt = options.importedAt ?? new Date().toISOString();
  const skipped: SkippedSourceItem[] = [];
  const warnings: ImportWarning[] = [];

  const { normalized } = stripWrapperDir(sourceFiles);

  const mdEntries: { origPath: string; relPath: string; bytes: Uint8Array }[] = [];
  const rawCsvEntries: { origPath: string; relPath: string; bytes: Uint8Array }[] = [];
  const attachmentRelPaths = new Set<string>();

  for (const entry of normalized) {
    const lower = entry.relPath.toLowerCase();
    if (lower.endsWith(".md")) {
      mdEntries.push(entry);
    } else if (lower.endsWith(".csv")) {
      rawCsvEntries.push(entry);
    } else if (lower.endsWith(".html") || lower.endsWith(".htm")) {
      skipped.push({ path: entry.origPath, reason: HTML_EXPORT_REASON });
    } else {
      skipped.push({ path: entry.origPath, reason: ATTACHMENT_REASON });
      attachmentRelPaths.add(lower);
    }
  }

  // Prefer `<Database> <id>_all.csv` over `<Database> <id>.csv` when both exist.
  const allCsvBaseSet = new Set<string>();
  for (const entry of rawCsvEntries) {
    const { baseStem, isAll } = stripCsvStem(entry.relPath.slice(0, -4));
    if (isAll) allCsvBaseSet.add(baseStem.toLowerCase());
  }

  const csvEntries: {
    origPath: string;
    relPath: string;
    baseStem: string;
    bytes: Uint8Array;
    rows: string[][];
    maxColumns: number;
  }[] = [];
  const supersededCsvToAll = new Map<string, string>();
  const maxCells = options.csvLimits?.maxCells ?? MAX_CSV_CELLS;

  for (const entry of rawCsvEntries) {
    const { baseStem, isAll } = stripCsvStem(entry.relPath.slice(0, -4));
    if (!isAll && allCsvBaseSet.has(baseStem.toLowerCase())) {
      skipped.push({ path: entry.origPath, reason: SUPERSEDED_CSV_REASON });
      supersededCsvToAll.set(entry.relPath.toLowerCase(), `${baseStem}_all.csv`.toLowerCase());
      continue;
    }

    const parsed = parseCsvBounded(decodeUtf8(entry.bytes), options.csvLimits);
    if (!parsed.ok) {
      skipped.push({ path: entry.origPath, reason: parsed.reason });
      continue;
    }

    // Also guard against header-width padding amplification (e.g. wide header + many 1-cell rows).
    if (parsed.rows.length > 0) {
      const headerWidth = parsed.rows[0]?.length ?? 0;
      let emittedCells = parsed.maxColumns;
      let exceedsCells = emittedCells > maxCells;
      if (!exceedsCells) {
        for (let r = 1; r < parsed.rows.length; r++) {
          const rowLen = parsed.rows[r]?.length ?? 0;
          emittedCells += Math.max(rowLen, headerWidth);
          if (emittedCells > maxCells) {
            exceedsCells = true;
            break;
          }
        }
      }
      if (exceedsCells) {
        skipped.push({ path: entry.origPath, reason: `CSV exceeds cell limit (${maxCells})` });
        continue;
      }
    }

    csvEntries.push({
      ...entry,
      baseStem,
      rows: parsed.rows,
      maxColumns: parsed.maxColumns,
    });
  }

  const allocationInputs = [
    ...mdEntries.map((e) => ({
      sourcePath: e.relPath,
      desiredId: desiredNotionConceptId(e.relPath.slice(0, -3)),
    })),
    ...csvEntries.map((e) => ({
      sourcePath: e.relPath,
      desiredId: desiredNotionConceptId(e.baseStem),
    })),
  ];

  const allocated = allocateConceptIds(allocationInputs);
  for (const w of allocated.warnings) warnings.push(w);

  // Build case-insensitive link lookup map (including superseded CSV aliases and Notion 32-hex ids).
  const idByRelPathLower = new Map<string, string>();
  const idByNotionHex = new Map<string, string>();

  for (const [relPath, conceptId] of allocated.idBySourcePath) {
    idByRelPathLower.set(relPath.toLowerCase(), conceptId);
    const stem = relPath.toLowerCase().endsWith(".csv")
      ? stripCsvStem(relPath.slice(0, -4)).baseStem
      : relPath.slice(0, -3);
    const leaf = stem.split("/").pop() ?? stem;
    const { notionId } = stripNotionIdSuffix(leaf);
    if (notionId && !idByNotionHex.has(notionId)) {
      idByNotionHex.set(notionId, conceptId);
    }
  }
  for (const [oldCsvLower, allCsvLower] of supersededCsvToAll) {
    const targetId = idByRelPathLower.get(allCsvLower);
    if (targetId) idByRelPathLower.set(oldCsvLower, targetId);
  }

  // Pre-parse all Markdown pages so CSV databases can link row titles to row concepts.
  const parsedMd = new Map<
    string,
    { entry: (typeof mdEntries)[number]; conceptId: string; parsed: ParsedNotionPage }
  >();
  // Map parentFolderLower -> Map<rowTitleLower, conceptId>
  const rowLookupByFolder = new Map<string, Map<string, string>>();

  for (const entry of [...mdEntries].sort((a, b) => compareStrings(a.relPath, b.relPath))) {
    const conceptId = allocated.idBySourcePath.get(entry.relPath);
    if (!conceptId) continue;
    const stem = entry.relPath.slice(0, -3);
    const leaf = stem.split("/").pop() ?? stem;
    const fallbackTitle = stripNotionIdSuffix(leaf).clean;
    const parsed = extractNotionTitleAndProperties(decodeUtf8(entry.bytes), fallbackTitle);
    parsedMd.set(entry.relPath, { entry, conceptId, parsed });

    const slashIdx = entry.relPath.lastIndexOf("/");
    if (slashIdx !== -1) {
      const folderLower = entry.relPath.slice(0, slashIdx).toLowerCase();
      let folderMap = rowLookupByFolder.get(folderLower);
      if (!folderMap) {
        folderMap = new Map<string, string>();
        rowLookupByFolder.set(folderLower, folderMap);
      }
      if (!folderMap.has(fallbackTitle.toLowerCase())) {
        folderMap.set(fallbackTitle.toLowerCase(), conceptId);
      }
      if (!folderMap.has(parsed.title.toLowerCase())) {
        folderMap.set(parsed.title.toLowerCase(), conceptId);
      }
    }
  }

  const files: BundleFile[] = [];

  // Emit Markdown pages.
  for (const { entry, conceptId, parsed } of parsedMd.values()) {
    const rewrittenBody = transformOutsideCode(parsed.body, (segment) => {
      const safeSegment = stripDangerousHtmlInMarkdown(stripUnsafeMarkdownLinks(segment));
      return rewriteMarkdownLinksLinear(safeSegment, ({ full, bang, label, url, titleSuffix }) => {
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

        const resolved = resolveRelativePosixPath(entry.relPath, decoded);
        if (resolved !== null) {
          const direct = idByRelPathLower.get(resolved.toLowerCase());
          if (direct) {
            return formatMarkdownLink(
              label || decoded,
              relativeConceptLink(conceptId, direct, fragment),
            );
          }
          if (attachmentRelPaths.has(resolved.toLowerCase())) {
            return attachmentPlaceholder(decoded);
          }
          // Try matching by trailing 32-hex Notion id if the path was renamed slightly.
          const resolvedLeaf =
            resolved
              .replace(/\.(md|csv)$/i, "")
              .split("/")
              .pop() ?? "";
          const { notionId } = stripNotionIdSuffix(resolvedLeaf);
          if (notionId) {
            const byHex = idByNotionHex.get(notionId);
            if (byHex) {
              return formatMarkdownLink(
                label || decoded,
                relativeConceptLink(conceptId, byHex, fragment),
              );
            }
          }
          if (resolved.toLowerCase().endsWith(".md") || resolved.toLowerCase().endsWith(".csv")) {
            const stem = resolved.toLowerCase().endsWith(".csv")
              ? stripCsvStem(resolved.slice(0, -4)).baseStem
              : resolved.slice(0, -3);
            const fallbackId = desiredNotionConceptId(stem);
            return formatMarkdownLink(
              label || decoded,
              relativeConceptLink(conceptId, fallbackId, fragment),
            );
          }
        }

        if (/\.[a-z0-9]{1,8}$/i.test(decoded) && !/\.(md|csv)$/i.test(decoded)) {
          return attachmentPlaceholder(decoded);
        }
        return `${bang}[${label}](${url}${titleSuffix})`;
      });
    });

    const extra: Record<string, unknown> = {
      provenance: buildProvenance({
        source: "notion",
        sourceKey: `notion:${entry.origPath}`,
        sourcePath: entry.origPath,
        importedAt,
        sourceHash: sha256Prefixed(entry.bytes),
      }),
    };
    if (Object.keys(parsed.notionProps).length > 0) {
      extra.notion = parsed.notionProps;
    }

    const doc: ConceptDocument & { type: string } = {
      type: defaultType,
      title: parsed.title,
      tags: parsed.tags,
      extra,
      body: rewrittenBody,
    };
    files.push({ path: `${conceptId}.md`, content: serializeConceptFile(doc) });
  }

  // Emit CSV database concepts as GFM Markdown tables.
  for (const entry of [...csvEntries].sort((a, b) => compareStrings(a.relPath, b.relPath))) {
    const conceptId = allocated.idBySourcePath.get(entry.relPath);
    if (!conceptId) continue;
    const leaf = entry.baseStem.split("/").pop() ?? entry.baseStem;
    const title = stripNotionIdSuffix(leaf).clean;
    const rows = entry.rows;
    const rowLookup = rowLookupByFolder.get(entry.baseStem.toLowerCase());

    let body = "";
    if (rows.length > 0) {
      let colCount = 0;
      for (const r of rows) {
        if (r.length > colCount) colCount = r.length;
      }
      if (colCount > 0) {
        const headerRow = rows[0] ?? [];
        const headerWidth = headerRow.length;

        const formatRow = (
          cells: readonly string[],
          targetWidth: number,
          isDataRow: boolean,
        ): string => {
          const out: string[] = [];
          for (let c = 0; c < targetWidth; c++) {
            const rawCell = cells[c] ?? "";
            const sanitized = sanitizeCsvTableCell(rawCell);
            if (isDataRow && c === 0 && rowLookup) {
              const targetId = rowLookup.get(rawCell.trim().toLowerCase());
              if (targetId) {
                out.push(
                  formatMarkdownLink(
                    sanitized || targetId,
                    relativeConceptLink(conceptId, targetId),
                  ),
                );
                continue;
              }
            }
            out.push(sanitized);
          }
          return `| ${out.join(" | ")} |`;
        };

        // Header and separator span the widest row so GFM preserves extra columns on wider rows,
        // while shorter data rows only pad to the header width to avoid quadratic amplification.
        const lines: string[] = [
          formatRow(headerRow, colCount, false),
          `| ${Array<string>(colCount).fill("---").join(" | ")} |`,
        ];
        for (let r = 1; r < rows.length; r++) {
          const dataRow = rows[r] ?? [];
          const targetWidth = Math.max(dataRow.length, headerWidth);
          lines.push(formatRow(dataRow, targetWidth, true));
        }
        body = `${lines.join("\n")}\n`;
      }
    }

    // ASSUMPTION: Notion CSV databases use `defaultType` (default "Concept", configurable via
    // `--default-type`) rather than inventing a custom OKF type.
    const doc: ConceptDocument & { type: string } = {
      type: defaultType,
      title,
      tags: [],
      extra: {
        provenance: buildProvenance({
          source: "notion",
          sourceKey: `notion:${entry.origPath}`,
          sourcePath: entry.origPath,
          importedAt,
          sourceHash: sha256Prefixed(entry.bytes),
        }),
      },
      body,
    };
    files.push({ path: `${conceptId}.md`, content: serializeConceptFile(doc) });
  }

  skipped.sort((a, b) => compareStrings(a.path, b.path));
  return { files, skipped, warnings };
}
