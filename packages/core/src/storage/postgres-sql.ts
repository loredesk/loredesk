import type { SqlValue } from "./types.js";

type TokenKind =
  "whitespace" | "comment" | "literal" | "quoted_ident" | "word" | "placeholder" | "other";

interface Token {
  readonly kind: TokenKind;
  readonly end: number;
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isWhitespace(code: number): boolean {
  return (
    code === 32 || // space
    code === 9 || // \t
    code === 10 || // \n
    code === 13 || // \r
    code === 12 || // \f
    code === 11 // \v
  );
}

/** PostgreSQL unquoted identifier start / dollar-quote tag start: [A-Za-z_\u0080-\uFFFF]. */
function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 0x80;
}

/** PostgreSQL unquoted identifier continuation: [A-Za-z0-9_$\u0080-\uFFFF]. */
function isIdentPart(code: number): boolean {
  return isIdentStart(code) || isAsciiDigit(code) || code === 36;
}

/** PostgreSQL dollar-quote tag continuation: [A-Za-z0-9_\u0080-\uFFFF] (excludes `$`). */
function isDollarTagPart(code: number): boolean {
  return isIdentStart(code) || isAsciiDigit(code);
}

/**
 * Matches a PostgreSQL dollar-quote opening tag (`$$` or `$tag$`) starting at `start`.
 * Returns the end index (exclusive) of the opening delimiter, or `-1` if not a dollar-quote.
 */
function matchDollarQuoteStart(sql: string, start: number): number {
  const len = sql.length;
  if (start + 1 >= len) return -1;
  const next = sql.charCodeAt(start + 1);
  if (next === 36) {
    return start + 2;
  }
  if (!isIdentStart(next)) {
    return -1;
  }
  let j = start + 2;
  while (j < len && isDollarTagPart(sql.charCodeAt(j))) {
    j += 1;
  }
  if (j < len && sql.charCodeAt(j) === 36) {
    return j + 1;
  }
  return -1;
}

function scanSingleQuoted(sql: string, start: number, backslashEscapes: boolean): number {
  const len = sql.length;
  let j = start;
  while (j < len) {
    const code = sql.charCodeAt(j);
    if (backslashEscapes && code === 92) {
      // Backslash escapes the following character inside E'...' literals.
      j = Math.min(j + 2, len);
      continue;
    }
    if (code === 39) {
      if (j + 1 < len && sql.charCodeAt(j + 1) === 39) {
        j += 2;
        continue;
      }
      return j + 1;
    }
    j += 1;
  }
  return len;
}

function scanDoubleQuoted(sql: string, start: number): number {
  const len = sql.length;
  let j = start;
  while (j < len) {
    if (sql.charCodeAt(j) === 34) {
      if (j + 1 < len && sql.charCodeAt(j + 1) === 34) {
        j += 2;
        continue;
      }
      return j + 1;
    }
    j += 1;
  }
  return len;
}

function scanBlockComment(sql: string, start: number): number {
  const len = sql.length;
  let depth = 1;
  let j = start;
  while (j < len && depth > 0) {
    const code = sql.charCodeAt(j);
    if (code === 47 && j + 1 < len && sql.charCodeAt(j + 1) === 42) {
      depth += 1;
      j += 2;
    } else if (code === 42 && j + 1 < len && sql.charCodeAt(j + 1) === 47) {
      depth -= 1;
      j += 2;
    } else {
      j += 1;
    }
  }
  return j;
}

function scanNextToken(sql: string, start: number): Token {
  const len = sql.length;
  const code = sql.charCodeAt(start);

  if (code === 63) {
    return { kind: "placeholder", end: start + 1 };
  }

  if (isWhitespace(code)) {
    let j = start + 1;
    while (j < len && isWhitespace(sql.charCodeAt(j))) {
      j += 1;
    }
    return { kind: "whitespace", end: j };
  }

  // Plain single-quoted literal: standard_conforming_strings=on, so backslash is literal.
  if (code === 39) {
    return { kind: "literal", end: scanSingleQuoted(sql, start + 1, false) };
  }

  // Double-quoted identifier with "" escapes.
  if (code === 34) {
    return { kind: "quoted_ident", end: scanDoubleQuoted(sql, start + 1) };
  }

  // Single-line comment: -- ... to end of line or EOF.
  if (code === 45 && start + 1 < len && sql.charCodeAt(start + 1) === 45) {
    let j = start + 2;
    while (j < len && sql.charCodeAt(j) !== 10) {
      j += 1;
    }
    return { kind: "comment", end: j < len ? j + 1 : len };
  }

  // Nested PostgreSQL block comment: /* ... */.
  if (code === 47 && start + 1 < len && sql.charCodeAt(start + 1) === 42) {
    return { kind: "comment", end: scanBlockComment(sql, start + 2) };
  }

  // Dollar-quoted literal ($$...$$ or $tag$...$tag$) vs numbered parameter ($1, $2, ...).
  if (code === 36) {
    const precededByIdent = start > 0 && isIdentPart(sql.charCodeAt(start - 1));
    if (!precededByIdent) {
      const delimEnd = matchDollarQuoteStart(sql, start);
      if (delimEnd !== -1) {
        const delim = sql.slice(start, delimEnd);
        const closeIdx = sql.indexOf(delim, delimEnd);
        return {
          kind: "literal",
          end: closeIdx === -1 ? len : closeIdx + delim.length,
        };
      }
    }
    let j = start + 1;
    while (j < len && isAsciiDigit(sql.charCodeAt(j))) {
      j += 1;
    }
    return { kind: "other", end: j };
  }

  // Escape-string literal E'...' / e'...' (only when E/e is a standalone token) or unquoted word.
  if (isIdentStart(code)) {
    const precededByIdent = start > 0 && isIdentPart(sql.charCodeAt(start - 1));
    if (
      !precededByIdent &&
      (code === 69 || code === 101) &&
      start + 1 < len &&
      sql.charCodeAt(start + 1) === 39
    ) {
      return { kind: "literal", end: scanSingleQuoted(sql, start + 2, true) };
    }
    let j = start + 1;
    while (j < len && isIdentPart(sql.charCodeAt(j))) {
      j += 1;
    }
    return { kind: "word", end: j };
  }

  return { kind: "other", end: start + 1 };
}

/**
 * Rewrites positional `?` placeholders to PostgreSQL numbered placeholders (`$1`, `$2`, ...)
 * in a single lexer pass. Does not touch `?` inside string literals (`'...'`, `E'...'`,
 * `$$...$$`, `$tag$...$tag$`), double-quoted identifiers (`"..."`), line comments (`--`),
 * or nested block comments (`/* ... *\/`). Unterminated literals/comments are copied verbatim.
 */
export function translatePlaceholders(sql: string): string {
  if (!sql.includes("?")) return sql;

  const len = sql.length;
  let out = "";
  let lastFlush = 0;
  let paramIndex = 0;
  let i = 0;

  while (i < len) {
    const token = scanNextToken(sql, i);
    if (token.kind === "placeholder") {
      paramIndex += 1;
      out += `${sql.slice(lastFlush, i)}$${paramIndex}`;
      lastFlush = token.end;
    }
    i = token.end;
  }

  if (paramIndex === 0) return sql;
  return out + sql.slice(lastFlush);
}

/**
 * Counts positional `?` placeholders outside literals, quoted identifiers, and comments.
 */
export function countPlaceholders(sql: string): number {
  if (!sql.includes("?")) return 0;

  const len = sql.length;
  let count = 0;
  let i = 0;
  while (i < len) {
    const token = scanNextToken(sql, i);
    if (token.kind === "placeholder") {
      count += 1;
    }
    i = token.end;
  }
  return count;
}

/**
 * Converts a readonly `SqlValue` parameter list into a mutable array for `pg`.
 * Preserves all values (including `Uint8Array`, `bigint`, `number`, `string`, and `null`) as-is.
 */
export function normalizePostgresParams(params?: readonly SqlValue[]): SqlValue[] {
  if (!params || params.length === 0) return [];
  return [...params];
}

/**
 * Returns true if `sql` contains an unquoted `RETURNING` keyword (case-insensitive)
 * outside string literals, quoted identifiers, and comments.
 */
export function hasReturningClause(sql: string): boolean {
  if (!/returning/i.test(sql)) return false;

  const len = sql.length;
  let prevSignificantChar = "";
  let i = 0;
  while (i < len) {
    const token = scanNextToken(sql, i);
    if (token.kind === "word") {
      if (
        prevSignificantChar !== "." &&
        token.end - i === 9 &&
        sql.slice(i, token.end).toUpperCase() === "RETURNING"
      ) {
        return true;
      }
      prevSignificantChar = "";
    } else if (token.kind !== "whitespace" && token.kind !== "comment") {
      prevSignificantChar = token.end - i === 1 ? (sql[i] ?? "") : "";
    }
    i = token.end;
  }
  return false;
}

/**
 * Returns true if the first non-whitespace, non-comment token in `sql` is the
 * unquoted `INSERT` keyword (case-insensitive).
 */
export function isInsertStatement(sql: string): boolean {
  const len = sql.length;
  let i = 0;
  while (i < len) {
    const token = scanNextToken(sql, i);
    if (token.kind === "whitespace" || token.kind === "comment") {
      i = token.end;
      continue;
    }
    return (
      token.kind === "word" &&
      token.end - i === 6 &&
      sql.slice(i, token.end).toUpperCase() === "INSERT"
    );
  }
  return false;
}

/**
 * Strips trailing whitespace/comments and at most one trailing `;` outside
 * string literals, quoted identifiers, and comments so clauses like
 * `RETURNING id` can be appended safely.
 */
export function stripTrailingSemicolon(sql: string): string {
  const len = sql.length;
  let lastSigEnd = 0;
  let prevSigEnd = 0;
  let lastSigIsSemicolon = false;
  let i = 0;

  while (i < len) {
    const token = scanNextToken(sql, i);
    if (token.kind !== "whitespace" && token.kind !== "comment") {
      prevSigEnd = lastSigEnd;
      lastSigEnd = token.end;
      lastSigIsSemicolon =
        token.kind === "other" && token.end - i === 1 && sql.charCodeAt(i) === 59;
    }
    i = token.end;
  }

  return sql.slice(0, lastSigIsSemicolon ? prevSigEnd : lastSigEnd);
}
