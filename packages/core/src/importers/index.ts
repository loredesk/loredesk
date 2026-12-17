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
  clampConceptId,
  classifyUrlScheme,
  decodeUtf8,
  formatMarkdownLink,
  type IdAllocationInput,
  type IdAllocationResult,
  relativeConceptLink,
  resolveRelativePosixPath,
  slugifyPath,
  slugifySegment,
  stripDangerousHtmlInMarkdown,
  transformOutsideCode,
} from "./common.js";
export { convertConfluence } from "./confluence.js";
export { escapeMarkdownTableCell, parseCsv } from "./csv.js";
export {
  decodeHtmlEntities,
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
  parseHtml,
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
  MAX_SOURCE_FILE_BYTES,
  MAX_SOURCE_FILES,
  MAX_SOURCE_TOTAL_BYTES,
  type ReadSourceResult,
  type SkippedSourceItem,
  type SourceFile,
  type SourceLimits,
} from "./types.js";
export { readZipBytes, sanitizeArchivePath, type ZipReadResult } from "./zip.js";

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

  const skippedSources = [...read.skipped, ...converted.skipped].sort((a, b) =>
    compareStrings(a.path, b.path),
  );

  return {
    ...imported,
    warnings: [...converted.warnings, ...imported.warnings],
    skipped_sources: skippedSources,
  };
}
