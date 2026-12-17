import type { ChangeService } from "../concepts/change-service.js";
import { LoredeskError } from "../errors.js";
import { importFiles } from "../okf/import.js";
import { DEFAULT_CONCEPT_TYPE } from "../okf/types.js";
import { compareStrings } from "./common.js";
import { convertConfluence } from "./confluence.js";
import { convertNotion } from "./notion.js";
import { convertObsidian } from "./obsidian.js";
import { readSource } from "./source.js";
import {
  IMPORT_FROM_FORMATS,
  IMPORT_SOURCES,
  type ImportFromFormat,
  type ImportFromOptions,
  type ImportFromResult,
  type ImportSourceFormat,
} from "./types.js";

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
export { convertNotion, stripNotionIdSuffix } from "./notion.js";
export { convertObsidian } from "./obsidian.js";
export { readSource, readZipWithOneNestedLevel } from "./source.js";
export {
  type ConverterResult,
  type ConvertOptions,
  IMPORT_FROM_FORMATS,
  IMPORT_SOURCES,
  type ImportFromFormat,
  type ImportFromOptions,
  type ImportFromResult,
  type ImportSourceFormat,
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
 * Reads an Obsidian vault, Notion Markdown & CSV export, or Confluence HTML space export
 * from a local folder or `.zip` file, converts it in memory to OKF concepts, and imports
 * everything in one atomic, revertible `import` change through `ChangeService`.
 */
export async function importFrom(
  changes: ChangeService,
  actor: string,
  options: ImportFromOptions,
): Promise<ImportFromResult> {
  if (!isImportSourceFormat(options.source)) {
    throw new LoredeskError(
      "INVALID_ARGUMENT",
      `Unsupported import source '${String(options.source)}' (expected obsidian, notion, or confluence)`,
      { source: options.source },
    );
  }

  const read = await readSource(options.path);
  const convertOptions = {
    defaultType: options.defaultType ?? DEFAULT_CONCEPT_TYPE,
  };

  const converted =
    options.source === "obsidian"
      ? convertObsidian(read.files, convertOptions)
      : options.source === "notion"
        ? convertNotion(read.files, convertOptions)
        : convertConfluence(read.files, convertOptions);

  const { source, path: _path, ...importOpts } = options;
  const imported = await importFiles(changes, actor, converted.files, {
    ...importOpts,
    log: options.log ?? `import ${source} ${read.label}`,
  });

  const skippedSources = [...read.skipped, ...converted.skipped].sort((a, b) => {
    const byPath = compareStrings(a.path, b.path);
    return byPath !== 0 ? byPath : compareStrings(a.reason, b.reason);
  });

  return {
    ...imported,
    warnings: [...converted.warnings, ...imported.warnings],
    skipped_sources: skippedSources,
  };
}
