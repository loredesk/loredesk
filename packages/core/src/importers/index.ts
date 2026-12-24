import type { ChangeService } from "../concepts/change-service.js";
import { LoredeskError } from "../errors.js";
import { importFiles } from "../okf/import.js";
import { DEFAULT_CONCEPT_TYPE } from "../okf/types.js";
import { convertAgentsMd } from "./agents-md.js";
import { compareStrings } from "./common.js";
import { convertConfluence } from "./confluence.js";
import { convertGitHubIssues, fetchGitHubIssues } from "./github.js";
import { convertMarkdown } from "./markdown.js";
import { convertNotion } from "./notion.js";
import { convertObsidian } from "./obsidian.js";
import { readAgentsMdSource, readSource } from "./source.js";
import {
  type ConvertOptions,
  IMPORT_FROM_FORMATS,
  IMPORT_SOURCES,
  type ImportFromFormat,
  type ImportFromOptions,
  type ImportFromResult,
  type ImportSourceFormat,
  type SkippedSourceItem,
} from "./types.js";

export { convertAgentsMd } from "./agents-md.js";
export {
  allocateConceptIds,
  attachmentPlaceholder,
  type ClassifyUrlOptions,
  clampConceptId,
  classifyUrlScheme,
  DANGEROUS_HTML_TAGS,
  type DecodeHtmlEntitiesOptions,
  decodeHtmlEntities,
  decodeUtf8,
  escapeLtForMarkdown,
  formatMarkdownLink,
  type IdAllocationInput,
  type IdAllocationResult,
  MAX_HTML_SANITIZE_PASSES,
  type ParsedMarkdownLink,
  relativeConceptLink,
  resolveRelativePosixPath,
  rewriteMarkdownLinksLinear,
  type StripDangerousHtmlOptions,
  skipDangerousHtmlSubtree,
  slugifyPath,
  slugifySegment,
  stripDangerousHtmlInMarkdown,
  stripUnsafeMarkdownLinks,
  transformOutsideCode,
  type UrlClassification,
} from "./common.js";
export { convertConfluence } from "./confluence.js";
export {
  type CsvParseLimits,
  type CsvParseResult,
  escapeMarkdownTableCell,
  MAX_CSV_CELLS,
  MAX_CSV_COLUMNS,
  MAX_CSV_ROWS,
  parseCsv,
  parseCsvBounded,
  sanitizeCsvTableCell,
} from "./csv.js";
export { detectImportSource } from "./detect.js";
export { convertGitHubIssues, fetchGitHubIssues, parseGitHubRepoRef } from "./github.js";
export {
  elementText,
  findAllElements,
  findElement,
  type HtmlElementNode,
  type HtmlNode,
  type HtmlTextNode,
  type HtmlToMarkdownOptions,
  hasClass,
  htmlNodeToMarkdown,
  htmlToMarkdown,
  MAX_HTML_NESTING_DEPTH,
  parseHtml,
  sanitizeHtmlTextForMarkdown,
} from "./html.js";
export { convertMarkdown } from "./markdown.js";
export { convertNotion, stripNotionIdSuffix } from "./notion.js";
export { convertObsidian } from "./obsidian.js";
export {
  type BuildProvenanceParams,
  buildProvenance,
  redactSecrets,
  sha256Prefixed,
} from "./provenance.js";
export { readAgentsMdSource, readSource, readZipWithOneNestedLevel } from "./source.js";
export {
  type ConverterResult,
  type ConvertOptions,
  type GitHubImportMode,
  type GitHubImportOptions,
  type GitHubIssueLabel,
  type GitHubIssueMilestone,
  type GitHubIssueRecord,
  type GitHubIssueStateFilter,
  type GitHubIssueUser,
  IMPORT_FROM_FORMATS,
  IMPORT_SOURCES,
  type ImportFromFormat,
  type ImportFromOptions,
  type ImportFromResult,
  type ImportProvenance,
  type ImportSourceFormat,
  MAX_SOURCE_DEPTH,
  MAX_SOURCE_ENTRIES,
  MAX_SOURCE_FILE_BYTES,
  MAX_SOURCE_FILES,
  MAX_SOURCE_TOTAL_BYTES,
  type ReadSourceResult,
  type SkippedSourceItem,
  type SourceFile,
  type SourceLimits,
} from "./types.js";
export { readZipBytes, sanitizeArchivePath, type ZipReadResult, type ZipReadState } from "./zip.js";

export function isImportSourceFormat(value: string): value is ImportSourceFormat {
  return (IMPORT_SOURCES as readonly string[]).includes(value);
}

export function isImportFromFormat(value: string): value is ImportFromFormat {
  return (IMPORT_FROM_FORMATS as readonly string[]).includes(value);
}

/**
 * Reads an Obsidian vault, Notion Markdown & CSV export, Confluence HTML space export,
 * Markdown folder/file, repository agent instructions (`agents-md`), or GitHub issues,
 * converts it in memory to OKF concepts, and imports everything in one atomic, revertible
 * `import` change through `ChangeService` (or previews read-only when `dryRun: true`).
 */
export async function importFrom(
  changes: ChangeService,
  actor: string,
  options: ImportFromOptions,
): Promise<ImportFromResult> {
  if (!isImportSourceFormat(options.source)) {
    throw new LoredeskError(
      "INVALID_ARGUMENT",
      `Unsupported import source '${String(options.source)}' (expected ${IMPORT_SOURCES.join(", ")})`,
      { source: options.source },
    );
  }

  let label: string;
  let readSkipped: SkippedSourceItem[] = [];
  let converted: ReturnType<typeof convertObsidian>;

  if (options.source === "github") {
    const fetched = await fetchGitHubIssues(options.path, options.github);
    label = fetched.repo;
    const ghConvertOpts: ConvertOptions & { mode?: "task" | "concept" } = {};
    if (options.defaultType !== undefined) ghConvertOpts.defaultType = options.defaultType;
    if (options.importedAt !== undefined) ghConvertOpts.importedAt = options.importedAt;
    if (options.github?.mode !== undefined) ghConvertOpts.mode = options.github.mode;
    converted = convertGitHubIssues(fetched.repo, fetched.issues, actor, ghConvertOpts);
  } else if (options.source === "agents-md") {
    const read = await readAgentsMdSource(options.path);
    label = read.label;
    readSkipped = read.skipped;
    const convertOptions: ConvertOptions = {};
    if (options.defaultType !== undefined) convertOptions.defaultType = options.defaultType;
    if (options.importedAt !== undefined) convertOptions.importedAt = options.importedAt;
    converted = convertAgentsMd(read.files, convertOptions);
  } else {
    const read = await readSource(options.path, {
      stripSingleRootDir: options.source === "markdown" || options.source === "obsidian",
    });
    label = read.label;
    readSkipped = read.skipped;
    const convertOptions: ConvertOptions = {
      defaultType: options.defaultType ?? DEFAULT_CONCEPT_TYPE,
    };
    if (options.importedAt !== undefined) convertOptions.importedAt = options.importedAt;
    converted =
      options.source === "markdown"
        ? convertMarkdown(read.files, convertOptions)
        : options.source === "obsidian"
          ? convertObsidian(read.files, convertOptions)
          : options.source === "notion"
            ? convertNotion(read.files, convertOptions)
            : convertConfluence(read.files, convertOptions);
  }

  const { source, path: _path, github: _github, importedAt: _importedAt, ...importOpts } = options;
  const imported = await importFiles(changes, actor, converted.files, {
    ...importOpts,
    log: options.log ?? `import ${source} ${label}`,
  });

  const skippedSources = [...readSkipped, ...converted.skipped].sort((a, b) => {
    const byPath = compareStrings(a.path, b.path);
    return byPath !== 0 ? byPath : compareStrings(a.reason, b.reason);
  });

  const result: ImportFromResult = {
    ...imported,
    warnings: [...converted.warnings, ...imported.warnings],
    skipped_sources: skippedSources,
  };
  if (imported.dry_run && imported.samples) {
    result.samples = {
      ...imported.samples,
      skip: [...imported.skipped, ...skippedSources.map((s) => s.path)].sort().slice(0, 10),
    };
  }
  return result;
}
