export type CodexMcpEntry =
  { command: string; args: string[] } | { url: string; bearer_token_env_var: string };

export interface ParsedCodexLoredeskEntry {
  command?: string;
  args?: string[];
  url?: string;
  bearer_token_env_var?: string;
  extraKeys: string[];
}

export interface MergeCodexTomlResult {
  content: string;
  changed: boolean;
}

interface LoredeskSectionSpan {
  headerStartPos: number;
  lastKvEndPos: number;
}

interface ParsedTomlDocument {
  loredesk: ParsedCodexLoredeskEntry | undefined;
  sectionSpan: LoredeskSectionSpan | undefined;
  definedOutsideTable: boolean;
}

const BARE_KEY_CHAR_RE = /^[A-Za-z0-9_-]$/;
const HEX_4_RE = /^[0-9A-Fa-f]{4}$/;
const HEX_8_RE = /^[0-9A-Fa-f]{8}$/;

const DEC_INT_RE = /^[+-]?(?:0|[1-9](?:_?[0-9])*)$/;
const HEX_INT_RE = /^0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*$/;
const OCT_INT_RE = /^0o[0-7](?:_?[0-7])*$/;
const BIN_INT_RE = /^0b[01](?:_?[01])*$/;
const SPECIAL_FLOAT_RE = /^[+-]?(?:inf|nan)$/;
const FLOAT_RE =
  /^[+-]?(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*)?(?:[eE][+-]?[0-9](?:_?[0-9])*)?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d{2}:\d{2}:\d{2}(?:\.\d+)?$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?$/;

function formatTomlError(message: string, line: number, filePath?: string): Error {
  const location = filePath ? `${filePath}:${line}` : `line ${line}`;
  return new Error(`Invalid TOML (${location}): ${message}`);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function arraysEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isLoredeskPath(path: readonly string[]): boolean {
  return path.length === 2 && path[0] === "mcp_servers" && path[1] === "loredesk";
}

function detectEol(content: string): "\r\n" | "\n" {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

function parseTomlDocument(content: string, filePath?: string): ParsedTomlDocument {
  const src = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const bomOffset = content.startsWith("\uFEFF") ? 1 : 0;
  const len = src.length;
  let pos = 0;
  let line = 1;

  let currentTable: string[] = [];
  let inLoredeskTable = false;
  let sectionSpan: LoredeskSectionSpan | undefined;
  let definedOutsideTable = false;
  let loredesk: ParsedCodexLoredeskEntry | undefined;

  function fail(message: string, errLine = line): never {
    throw formatTomlError(message, errLine, filePath);
  }

  const peek = (offset = 0): string | undefined => src[pos + offset];

  const advance = (): string => {
    const ch = src[pos] ?? "";
    pos += 1;
    if (ch === "\n") {
      line += 1;
    }
    return ch;
  };

  const skipHorizontalWs = (): void => {
    while (pos < len) {
      const ch = src[pos];
      if (ch === " " || ch === "\t") {
        pos += 1;
      } else {
        break;
      }
    }
  };

  const skipCommentToEol = (): void => {
    if (src[pos] !== "#") return;
    while (pos < len && src[pos] !== "\n" && src[pos] !== "\r") {
      pos += 1;
    }
  };

  const consumeNewline = (): boolean => {
    if (src[pos] === "\r" && src[pos + 1] === "\n") {
      pos += 2;
      line += 1;
      return true;
    }
    if (src[pos] === "\n") {
      pos += 1;
      line += 1;
      return true;
    }
    if (src[pos] === "\r") {
      fail("unexpected bare carriage return");
    }
    return false;
  };

  const skipWsAndComments = (): void => {
    while (pos < len) {
      skipHorizontalWs();
      if (src[pos] === "#") {
        skipCommentToEol();
      }
      if (!consumeNewline()) {
        break;
      }
    }
  };

  const expectEndOfLine = (): number => {
    skipHorizontalWs();
    if (src[pos] === "#") {
      skipCommentToEol();
    }
    const lineEndPos = pos + bomOffset;
    if (pos >= len) {
      return lineEndPos;
    }
    if (!consumeNewline()) {
      fail(`unexpected token '${src[pos] ?? ""}' at end of line`);
    }
    return lineEndPos;
  };

  const parseEscape = (multiline: boolean): string => {
    const esc = advance();
    switch (esc) {
      case "b":
        return "\b";
      case "t":
        return "\t";
      case "n":
        return "\n";
      case "f":
        return "\f";
      case "r":
        return "\r";
      case '"':
        return '"';
      case "\\":
        return "\\";
      case "u": {
        const hex = src.slice(pos, pos + 4);
        if (!HEX_4_RE.test(hex)) {
          fail(`invalid unicode escape '\\u${hex}'`);
        }
        pos += 4;
        return String.fromCodePoint(Number.parseInt(hex, 16));
      }
      case "U": {
        const hex = src.slice(pos, pos + 8);
        if (!HEX_8_RE.test(hex)) {
          fail(`invalid unicode escape '\\U${hex}'`);
        }
        pos += 8;
        const codePoint = Number.parseInt(hex, 16);
        if (codePoint > 0x10ffff) {
          fail(`unicode code point out of range '\\U${hex}'`);
        }
        return String.fromCodePoint(codePoint);
      }
      case " ":
      case "\t":
      case "\r":
      case "\n": {
        if (!multiline) {
          fail(`invalid escape sequence '\\${esc}'`);
        }
        // Line-ending backslash in multiline basic strings: skip horizontal ws, newline, then any ws/newlines.
        if (esc === "\r") {
          if (src[pos] !== "\n") fail("unexpected bare carriage return in multiline string");
          pos += 1;
          line += 1;
        } else if (esc !== "\n") {
          skipHorizontalWs();
          if (!consumeNewline()) {
            fail("expected newline after line-ending backslash in multiline string");
          }
        }
        while (pos < len) {
          const next = src[pos];
          if (next === " " || next === "\t") {
            pos += 1;
          } else if (next === "\r" || next === "\n") {
            consumeNewline();
          } else {
            break;
          }
        }
        return "";
      }
      default:
        fail(`invalid escape sequence '\\${esc}'`);
    }
  };

  const parseBasicString = (): string => {
    const startLine = line;
    advance(); // consume opening "
    let out = "";
    while (pos < len) {
      const ch = src[pos];
      if (ch === '"') {
        pos += 1;
        return out;
      }
      if (ch === "\n" || ch === "\r") {
        fail("unclosed quoted string", startLine);
      }
      if (ch === "\\") {
        pos += 1;
        out += parseEscape(false);
        continue;
      }
      out += advance();
    }
    fail("unclosed quoted string", startLine);
  };

  const parseMultilineBasicString = (): string => {
    const startLine = line;
    pos += 3; // consume """
    // Immediate newline after opening delimiter is trimmed per TOML spec.
    consumeNewline();
    let out = "";
    while (pos < len) {
      if (src[pos] === '"' && src[pos + 1] === '"' && src[pos + 2] === '"') {
        let quoteCount = 0;
        while (src[pos + quoteCount] === '"') {
          quoteCount += 1;
        }
        if (quoteCount <= 5) {
          // Up to 2 trailing quotes may be part of the string content before the closing """.
          out += '"'.repeat(quoteCount - 3);
          pos += quoteCount;
          return out;
        }
        fail("too many consecutive quotes in multiline basic string", startLine);
      }
      if (src[pos] === "\\") {
        pos += 1;
        out += parseEscape(true);
        continue;
      }
      if (src[pos] === "\r" && src[pos + 1] === "\n") {
        out += "\n";
        pos += 2;
        line += 1;
        continue;
      }
      out += advance();
    }
    fail("unclosed multiline basic string", startLine);
  };

  const parseLiteralString = (): string => {
    const startLine = line;
    advance(); // consume opening '
    let out = "";
    while (pos < len) {
      const ch = src[pos];
      if (ch === "'") {
        pos += 1;
        return out;
      }
      if (ch === "\n" || ch === "\r") {
        fail("unclosed literal string", startLine);
      }
      out += advance();
    }
    fail("unclosed literal string", startLine);
  };

  const parseMultilineLiteralString = (): string => {
    const startLine = line;
    pos += 3; // consume '''
    consumeNewline();
    let out = "";
    while (pos < len) {
      if (src[pos] === "'" && src[pos + 1] === "'" && src[pos + 2] === "'") {
        let quoteCount = 0;
        while (src[pos + quoteCount] === "'") {
          quoteCount += 1;
        }
        if (quoteCount <= 5) {
          out += "'".repeat(quoteCount - 3);
          pos += quoteCount;
          return out;
        }
        fail("too many consecutive quotes in multiline literal string", startLine);
      }
      if (src[pos] === "\r" && src[pos + 1] === "\n") {
        out += "\n";
        pos += 2;
        line += 1;
        continue;
      }
      out += advance();
    }
    fail("unclosed multiline literal string", startLine);
  };

  const parseKeySegment = (): string => {
    const ch = src[pos];
    if (ch === '"') {
      if (src[pos + 1] === '"' && src[pos + 2] === '"') {
        fail("multiline strings are not valid keys");
      }
      return parseBasicString();
    }
    if (ch === "'") {
      if (src[pos + 1] === "'" && src[pos + 2] === "'") {
        fail("multiline strings are not valid keys");
      }
      return parseLiteralString();
    }
    const start = pos;
    while (pos < len && BARE_KEY_CHAR_RE.test(src[pos] ?? "")) {
      pos += 1;
    }
    if (pos === start) {
      fail("expected key name");
    }
    return src.slice(start, pos);
  };

  const parseKeyPath = (): string[] => {
    const segments: string[] = [];
    segments.push(parseKeySegment());
    while (true) {
      skipHorizontalWs();
      if (src[pos] !== ".") break;
      pos += 1;
      skipHorizontalWs();
      segments.push(parseKeySegment());
    }
    return segments;
  };

  const parseBareScalar = (): unknown => {
    const start = pos;
    const startLine = line;
    while (pos < len) {
      const ch = src[pos];
      if (
        ch === undefined ||
        ch === " " ||
        ch === "\t" ||
        ch === "\n" ||
        ch === "\r" ||
        ch === "#" ||
        ch === "," ||
        ch === "]" ||
        ch === "}"
      ) {
        break;
      }
      pos += 1;
    }
    let raw = src.slice(start, pos);
    // Support RFC 3339 space-separated date-time (e.g. 2024-01-01 12:00:00Z).
    if (DATE_RE.test(raw) && src[pos] === " " && /^\d{2}:\d{2}:\d{2}/.test(src.slice(pos + 1))) {
      pos += 1;
      while (pos < len) {
        const ch = src[pos];
        if (
          ch === undefined ||
          ch === " " ||
          ch === "\t" ||
          ch === "\n" ||
          ch === "\r" ||
          ch === "#" ||
          ch === "," ||
          ch === "]" ||
          ch === "}"
        ) {
          break;
        }
        pos += 1;
      }
      raw = src.slice(start, pos);
    }
    if (raw === "") {
      fail("missing value", startLine);
    }
    if (raw === "true") return true;
    if (raw === "false") return false;
    if (DEC_INT_RE.test(raw)) return Number.parseInt(raw.replaceAll("_", ""), 10);
    if (HEX_INT_RE.test(raw)) return Number.parseInt(raw.slice(2).replaceAll("_", ""), 16);
    if (OCT_INT_RE.test(raw)) return Number.parseInt(raw.slice(2).replaceAll("_", ""), 8);
    if (BIN_INT_RE.test(raw)) return Number.parseInt(raw.slice(2).replaceAll("_", ""), 2);
    if (SPECIAL_FLOAT_RE.test(raw)) {
      if (raw.endsWith("nan")) return Number.NaN;
      return raw.startsWith("-") ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
    }
    if ((raw.includes(".") || raw.includes("e") || raw.includes("E")) && FLOAT_RE.test(raw)) {
      return Number.parseFloat(raw.replaceAll("_", ""));
    }
    if (DATE_RE.test(raw) || TIME_RE.test(raw) || DATETIME_RE.test(raw)) {
      return raw;
    }
    fail(`invalid TOML value '${raw}'`, startLine);
  };

  const parseArray = (): unknown[] => {
    const startLine = line;
    advance(); // consume [
    const items: unknown[] = [];
    skipWsAndComments();
    if (src[pos] === "]") {
      pos += 1;
      return items;
    }
    while (pos < len) {
      skipWsAndComments();
      if (src[pos] === "]") {
        pos += 1;
        return items;
      }
      items.push(parseValue());
      skipWsAndComments();
      if (src[pos] === ",") {
        pos += 1;
        skipWsAndComments();
        if (src[pos] === "]") {
          pos += 1;
          return items;
        }
        continue;
      }
      if (src[pos] === "]") {
        pos += 1;
        return items;
      }
      if (pos >= len) {
        fail("unclosed array '['", startLine);
      }
      fail("expected ',' or ']' in array", line);
    }
    fail("unclosed array '['", startLine);
  };

  const parseInlineTable = (): Record<string, unknown> => {
    const startLine = line;
    advance(); // consume {
    const obj: Record<string, unknown> = {};
    skipHorizontalWs();
    if (src[pos] === "}") {
      pos += 1;
      return obj;
    }
    while (pos < len) {
      skipHorizontalWs();
      if (src[pos] === "\n" || src[pos] === "\r") {
        fail("unclosed inline table '{'", startLine);
      }
      const keyPath = parseKeyPath();
      skipHorizontalWs();
      if (src[pos] !== "=") {
        fail("expected '=' in inline table");
      }
      pos += 1;
      skipHorizontalWs();
      const val = parseValue();
      let cursor = obj;
      for (let i = 0; i < keyPath.length - 1; i += 1) {
        const seg = keyPath[i];
        if (seg === undefined) continue;
        const existing = cursor[seg];
        if (existing === undefined) {
          const next: Record<string, unknown> = {};
          cursor[seg] = next;
          cursor = next;
        } else if (isPlainRecord(existing)) {
          cursor = existing;
        } else {
          fail(`conflicting inline table key '${keyPath.join(".")}'`);
        }
      }
      const lastSeg = keyPath[keyPath.length - 1];
      if (lastSeg !== undefined) {
        if (Object.hasOwn(cursor, lastSeg)) {
          fail(`duplicate key '${keyPath.join(".")}' in inline table`);
        }
        cursor[lastSeg] = val;
      }
      skipHorizontalWs();
      if (src[pos] === ",") {
        pos += 1;
        skipHorizontalWs();
        if (src[pos] === "}") {
          pos += 1;
          return obj;
        }
        continue;
      }
      if (src[pos] === "}") {
        pos += 1;
        return obj;
      }
      fail("expected ',' or '}' in inline table");
    }
    fail("unclosed inline table '{'", startLine);
  };

  const parseValue = (): unknown => {
    const ch = src[pos];
    if (ch === undefined || ch === "\n" || ch === "\r" || ch === "#") {
      fail("missing value");
    }
    if (ch === '"') {
      if (peek(1) === '"' && peek(2) === '"') {
        return parseMultilineBasicString();
      }
      return parseBasicString();
    }
    if (ch === "'") {
      if (peek(1) === "'" && peek(2) === "'") {
        return parseMultilineLiteralString();
      }
      return parseLiteralString();
    }
    if (ch === "[") {
      return parseArray();
    }
    if (ch === "{") {
      return parseInlineTable();
    }
    return parseBareScalar();
  };

  const ensureLoredeskEntry = (): ParsedCodexLoredeskEntry => {
    if (loredesk === undefined) {
      loredesk = { extraKeys: [] };
    }
    return loredesk;
  };

  const assignLoredeskField = (field: string, value: unknown, errLine: number): void => {
    const entry = ensureLoredeskEntry();
    if (field === "command") {
      if (entry.command !== undefined) {
        fail("duplicate key 'command' in [mcp_servers.loredesk]", errLine);
      }
      if (typeof value !== "string") {
        fail("expected string for 'command' in [mcp_servers.loredesk]", errLine);
      }
      entry.command = value;
      return;
    }
    if (field === "args") {
      if (entry.args !== undefined) {
        fail("duplicate key 'args' in [mcp_servers.loredesk]", errLine);
      }
      if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
        fail("expected array of strings for 'args' in [mcp_servers.loredesk]", errLine);
      }
      entry.args = value;
      return;
    }
    if (field === "url") {
      if (entry.url !== undefined) {
        fail("duplicate key 'url' in [mcp_servers.loredesk]", errLine);
      }
      if (typeof value !== "string") {
        fail("expected string for 'url' in [mcp_servers.loredesk]", errLine);
      }
      entry.url = value;
      return;
    }
    if (field === "bearer_token_env_var") {
      if (entry.bearer_token_env_var !== undefined) {
        fail("duplicate key 'bearer_token_env_var' in [mcp_servers.loredesk]", errLine);
      }
      if (typeof value !== "string") {
        fail("expected string for 'bearer_token_env_var' in [mcp_servers.loredesk]", errLine);
      }
      entry.bearer_token_env_var = value;
      return;
    }
    if (entry.extraKeys.includes(field)) {
      fail(`duplicate key '${field}' in [mcp_servers.loredesk]`, errLine);
    }
    entry.extraKeys.push(field);
  };

  while (pos < len) {
    skipWsAndComments();
    if (pos >= len) break;

    let lineStart = pos;
    while (lineStart > 0 && (src[lineStart - 1] === " " || src[lineStart - 1] === "\t")) {
      lineStart -= 1;
    }
    const stmtStartPos = lineStart + bomOffset;
    const stmtStartLine = line;

    if (src[pos] === "[") {
      const isArrayTable = src[pos + 1] === "[";
      pos += isArrayTable ? 2 : 1;
      skipHorizontalWs();
      if (src[pos] === "]" || src[pos] === "\n" || src[pos] === "\r" || pos >= len) {
        fail("unclosed or empty table header", stmtStartLine);
      }
      const headerPath = parseKeyPath();
      skipHorizontalWs();
      if (isArrayTable) {
        if (src[pos] !== "]" || src[pos + 1] !== "]") {
          fail("unclosed array-of-tables header '[['", stmtStartLine);
        }
        pos += 2;
      } else {
        if (src[pos] !== "]") {
          fail("unclosed table header '['", stmtStartLine);
        }
        pos += 1;
      }
      const lineEndPos = expectEndOfLine();

      currentTable = headerPath;
      if (isLoredeskPath(headerPath)) {
        if (isArrayTable) {
          fail("[[mcp_servers.loredesk]] cannot be an array of tables", stmtStartLine);
        }
        if (sectionSpan !== undefined) {
          fail("duplicate [mcp_servers.loredesk] section", stmtStartLine);
        }
        inLoredeskTable = true;
        sectionSpan = {
          headerStartPos: stmtStartPos,
          lastKvEndPos: lineEndPos,
        };
        ensureLoredeskEntry();
      } else {
        inLoredeskTable = false;
      }
      continue;
    }

    const keyPath = parseKeyPath();
    skipHorizontalWs();
    if (src[pos] !== "=") {
      fail("invalid key/value line: expected '='", stmtStartLine);
    }
    pos += 1;
    skipHorizontalWs();
    const value = parseValue();
    const lineEndPos = expectEndOfLine();

    const fullPath = [...currentTable, ...keyPath];
    if (inLoredeskTable && sectionSpan !== undefined) {
      sectionSpan.lastKvEndPos = lineEndPos;
      if (keyPath.length === 1 && keyPath[0] !== undefined) {
        assignLoredeskField(keyPath[0], value, stmtStartLine);
      } else {
        const joined = keyPath.join(".");
        const entry = ensureLoredeskEntry();
        if (!entry.extraKeys.includes(joined)) {
          entry.extraKeys.push(joined);
        }
      }
    } else if (fullPath[0] === "mcp_servers" && fullPath[1] === "loredesk") {
      definedOutsideTable = true;
      if (fullPath.length === 2) {
        if (!isPlainRecord(value)) {
          fail("expected table for 'mcp_servers.loredesk'", stmtStartLine);
        }
        ensureLoredeskEntry();
        for (const [k, v] of Object.entries(value)) {
          assignLoredeskField(k, v, stmtStartLine);
        }
      } else if (fullPath.length === 3 && fullPath[2] !== undefined) {
        assignLoredeskField(fullPath[2], value, stmtStartLine);
      } else {
        const joined = fullPath.slice(2).join(".");
        const entry = ensureLoredeskEntry();
        if (!entry.extraKeys.includes(joined)) {
          entry.extraKeys.push(joined);
        }
      }
    }
  }

  return { loredesk, sectionSpan, definedOutsideTable };
}

export function codexEntryMatches(
  existing: ParsedCodexLoredeskEntry | undefined,
  desired: CodexMcpEntry,
): boolean {
  if (existing === undefined) return false;
  if ("command" in desired) {
    return (
      existing.command === desired.command &&
      arraysEqual(existing.args, desired.args) &&
      existing.url === undefined &&
      existing.bearer_token_env_var === undefined
    );
  }
  return (
    existing.url === desired.url &&
    existing.bearer_token_env_var === desired.bearer_token_env_var &&
    existing.command === undefined &&
    existing.args === undefined
  );
}

export function formatCodexLoredeskSection(desired: CodexMcpEntry, eol = "\n"): string {
  if ("command" in desired) {
    const formattedArgs = desired.args.map((arg) => JSON.stringify(arg)).join(", ");
    return [
      "[mcp_servers.loredesk]",
      `command = ${JSON.stringify(desired.command)}`,
      `args = [${formattedArgs}]`,
    ].join(eol);
  }
  return [
    "[mcp_servers.loredesk]",
    `url = ${JSON.stringify(desired.url)}`,
    `bearer_token_env_var = ${JSON.stringify(desired.bearer_token_env_var)}`,
  ].join(eol);
}

export function readCodexLoredeskEntry(
  content: string,
  filePath?: string,
): ParsedCodexLoredeskEntry | undefined {
  if (content.trim() === "") return undefined;
  return parseTomlDocument(content, filePath).loredesk;
}

export function mergeCodexLoredeskToml(
  content: string,
  desired: CodexMcpEntry,
  filePath?: string,
): MergeCodexTomlResult {
  const eol = detectEol(content);
  const formattedSection = formatCodexLoredeskSection(desired, eol);

  if (content.trim() === "") {
    return {
      content: `${formattedSection}${eol}`,
      changed: true,
    };
  }

  const parsed = parseTomlDocument(content, filePath);

  if (parsed.definedOutsideTable && parsed.sectionSpan !== undefined) {
    const target = filePath ? ` in ${filePath}` : "";
    throw new Error(
      `Found inline or dotted 'mcp_servers.loredesk' definition${target}; please convert it to a [mcp_servers.loredesk] section before running connect.`,
    );
  }

  if (codexEntryMatches(parsed.loredesk, desired)) {
    return {
      content,
      changed: false,
    };
  }

  if (parsed.definedOutsideTable) {
    const target = filePath ? ` in ${filePath}` : "";
    throw new Error(
      `Found inline or dotted 'mcp_servers.loredesk' definition${target}; please convert it to a [mcp_servers.loredesk] section before running connect.`,
    );
  }

  if (parsed.sectionSpan !== undefined) {
    const before = content.slice(0, parsed.sectionSpan.headerStartPos);
    const after = content.slice(parsed.sectionSpan.lastKvEndPos);
    const trailing = after === "" ? eol : after;
    return {
      content: `${before}${formattedSection}${trailing}`,
      changed: true,
    };
  }

  // Append cleanly at the end of the file, preserving all prior content byte-for-byte.
  let separator: string;
  if (content.endsWith(`${eol}${eol}`)) {
    separator = "";
  } else if (content.endsWith(eol)) {
    separator = eol;
  } else {
    separator = `${eol}${eol}`;
  }

  return {
    content: `${content}${separator}${formattedSection}${eol}`,
    changed: true,
  };
}
