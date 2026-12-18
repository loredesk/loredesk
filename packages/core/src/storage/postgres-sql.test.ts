import { describe, expect, it } from "vitest";
import { openPostgresStorage } from "./postgres.js";
import {
  countPlaceholders,
  hasReturningClause,
  isInsertStatement,
  normalizePostgresParams,
  stripTrailingSemicolon,
  translatePlaceholders,
} from "./postgres-sql.js";

describe("translatePlaceholders", () => {
  it("returns SQL unchanged when there are no placeholders", () => {
    const sql = "SELECT id, title FROM concepts ORDER BY id ASC";
    expect(translatePlaceholders(sql)).toBe(sql);
    expect(countPlaceholders(sql)).toBe(0);
  });

  it("translates single, multiple, and adjacent placeholders in order", () => {
    expect(translatePlaceholders("SELECT * FROM concepts WHERE id = ?")).toBe(
      "SELECT * FROM concepts WHERE id = $1",
    );
    expect(translatePlaceholders("INSERT INTO t (a, b, c) VALUES (?,?,?)")).toBe(
      "INSERT INTO t (a, b, c) VALUES ($1,$2,$3)",
    );
    expect(countPlaceholders("INSERT INTO t (a, b, c) VALUES (?,?,?)")).toBe(3);
  });

  it("ignores ? inside plain single-quoted strings and handles '' escapes", () => {
    const sql = "SELECT 'what?' AS q, 'it''s ? still literal' FROM t WHERE a = ? AND b = 'x\\'";
    expect(translatePlaceholders(sql)).toBe(
      "SELECT 'what?' AS q, 'it''s ? still literal' FROM t WHERE a = $1 AND b = 'x\\'",
    );
    // With standard_conforming_strings=on, backslash is literal in plain '...' so 'x\' closes the literal.
    expect(translatePlaceholders("SELECT 'x\\' || ?")).toBe("SELECT 'x\\' || $1");
  });

  it("ignores ? inside E'...' and e'...' escape strings with backslash and '' escapes", () => {
    expect(translatePlaceholders("SELECT E'don\\'t touch ?' || ?")).toBe(
      "SELECT E'don\\'t touch ?' || $1",
    );
    expect(translatePlaceholders("SELECT e'escaped quote \\'? and ''?''' || ?")).toBe(
      "SELECT e'escaped quote \\'? and ''?''' || $1",
    );
    // Escaped trailing backslash (\\) does NOT escape the closing quote.
    expect(translatePlaceholders("SELECT E'trailing\\\\' || ?")).toBe(
      "SELECT E'trailing\\\\' || $1",
    );
    // Escaped backslash followed by '' doubled quote stays inside the string.
    expect(translatePlaceholders("SELECT E'a\\\\''b?c' || ?")).toBe("SELECT E'a\\\\''b?c' || $1");
  });

  it("only treats E/e as escape-string prefix when it is a standalone token", () => {
    // 'CASE' ends in 'E', so the following string is a plain string where backslash is literal.
    expect(translatePlaceholders("SELECT CASE'a\\' WHEN ? THEN 1 END")).toBe(
      "SELECT CASE'a\\' WHEN $1 THEN 1 END",
    );
    expect(translatePlaceholders("SELECT foo_e'a\\' || ?")).toBe("SELECT foo_e'a\\' || $1");
  });

  it('ignores ? inside double-quoted identifiers with "" escapes', () => {
    const sql = 'SELECT "col?name", "a""?""b" FROM "tbl?" WHERE "col?name" = ?';
    expect(translatePlaceholders(sql)).toBe(
      'SELECT "col?name", "a""?""b" FROM "tbl?" WHERE "col?name" = $1',
    );
  });

  it("ignores ? inside single-line -- comments (with and without trailing newline)", () => {
    const withNewline = "SELECT id -- why?\nFROM concepts WHERE id = ? -- trailing?";
    expect(translatePlaceholders(withNewline)).toBe(
      "SELECT id -- why?\nFROM concepts WHERE id = $1 -- trailing?",
    );
    const eofComment = "SELECT 1 -- just a comment with ?";
    expect(translatePlaceholders(eofComment)).toBe(eofComment);
  });

  it("ignores ? inside /* */ block comments including nested PostgreSQL comments", () => {
    const sql = "SELECT /* outer ? /* inner ? */ still outer ? */ id FROM t WHERE id = ? /* ? */";
    expect(translatePlaceholders(sql)).toBe(
      "SELECT /* outer ? /* inner ? */ still outer ? */ id FROM t WHERE id = $1 /* ? */",
    );
    expect(countPlaceholders(sql)).toBe(1);
  });

  it("ignores ? inside $$...$$ and $tag$...$tag$ dollar-quoted strings", () => {
    expect(translatePlaceholders("SELECT $$what? 'not' -- closed$$ || ?")).toBe(
      "SELECT $$what? 'not' -- closed$$ || $1",
    );
    expect(translatePlaceholders("SELECT $body$outer $$inner?$$ still ?$body$ || ?")).toBe(
      "SELECT $body$outer $$inner?$$ still ?$body$ || $1",
    );
    // Non-ASCII tag characters are valid in PostgreSQL dollar-quote tags.
    expect(translatePlaceholders("SELECT $łódź$?$łódź$ || ?")).toBe("SELECT $łódź$?$łódź$ || $1");
  });

  it("preserves existing $1/$2 parameters and identifiers containing $", () => {
    expect(translatePlaceholders("SELECT $1, $2 FROM t WHERE a = ?")).toBe(
      "SELECT $1, $2 FROM t WHERE a = $1",
    );
    expect(translatePlaceholders("SELECT foo$bar, foo$bar$baz FROM t WHERE x = ? AND y = ?")).toBe(
      "SELECT foo$bar, foo$bar$baz FROM t WHERE x = $1 AND y = $2",
    );
    // $1 followed immediately by another token should not trigger dollar-quoting.
    expect(translatePlaceholders("SELECT $1::text, ?")).toBe("SELECT $1::text, $1");
  });

  it("does not throw on unterminated strings, identifiers, dollar-quotes, or comments", () => {
    expect(translatePlaceholders("SELECT ? || 'unterminated ?")).toBe(
      "SELECT $1 || 'unterminated ?",
    );
    expect(translatePlaceholders("SELECT ? || E'unterminated \\")).toBe(
      "SELECT $1 || E'unterminated \\",
    );
    expect(translatePlaceholders('SELECT ? , "unterminated ?')).toBe('SELECT $1 , "unterminated ?');
    expect(translatePlaceholders("SELECT ? /* unterminated /* nested ? */ still open ?")).toBe(
      "SELECT $1 /* unterminated /* nested ? */ still open ?",
    );
    expect(translatePlaceholders("SELECT ? || $tag$unterminated ?")).toBe(
      "SELECT $1 || $tag$unterminated ?",
    );
    expect(translatePlaceholders("SELECT ? || $$unterminated ?")).toBe(
      "SELECT $1 || $$unterminated ?",
    );
  });

  it("translates real Loredesk core queries accurately", () => {
    const openChangeSql =
      "INSERT INTO changes (at, actor, kind, message, reverts) VALUES (?, ?, ?, ?, ?)";
    expect(translatePlaceholders(openChangeSql)).toBe(
      "INSERT INTO changes (at, actor, kind, message, reverts) VALUES ($1, $2, $3, $4, $5)",
    );

    const upsertSettingSql = `INSERT INTO desk_settings (key, value, updated_at)
VALUES (?, ?, ?)
ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`;
    expect(translatePlaceholders(upsertSettingSql)).toBe(
      `INSERT INTO desk_settings (key, value, updated_at)
VALUES ($1, $2, $3)
ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    );

    const jsonExtractSql = `SELECT e.seq, e.payload
FROM events e
WHERE (e.kind = 'lease.expired' AND json_extract(e.payload, '$.owner') = ?)
  AND e.seq > ?
ORDER BY e.seq ASC
LIMIT ?`;
    expect(translatePlaceholders(jsonExtractSql)).toBe(
      `SELECT e.seq, e.payload
FROM events e
WHERE (e.kind = 'lease.expired' AND json_extract(e.payload, '$.owner') = $1)
  AND e.seq > $2
ORDER BY e.seq ASC
LIMIT $3`,
    );
  });
});

describe("normalizePostgresParams", () => {
  it("returns an empty array when params are omitted or empty", () => {
    expect(normalizePostgresParams()).toEqual([]);
    expect(normalizePostgresParams([])).toEqual([]);
  });

  it("preserves all SqlValue types including Uint8Array without mutating input", () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const input = ["text", 42, 99n, null, bytes] as const;
    const normalized = normalizePostgresParams(input);
    expect(normalized).toEqual(["text", 42, 99n, null, bytes]);
    expect(normalized).not.toBe(input);
    expect(normalized[4]).toBe(bytes);
  });
});

describe("hasReturningClause", () => {
  it("detects unquoted RETURNING keywords case-insensitively", () => {
    expect(hasReturningClause("INSERT INTO changes (at) VALUES (?) RETURNING id")).toBe(true);
    expect(hasReturningClause("update t set a = ? where id = ? returning *")).toBe(true);
    expect(hasReturningClause("DELETE FROM t WHERE id = ?\nReturning id, name")).toBe(true);
  });

  it("ignores RETURNING inside strings, comments, quoted identifiers, and substrings", () => {
    expect(hasReturningClause("INSERT INTO t (a) VALUES ('RETURNING')")).toBe(false);
    expect(hasReturningClause('INSERT INTO t ("returning") VALUES (?)')).toBe(false);
    expect(hasReturningClause("INSERT INTO t (a) VALUES (?) -- RETURNING id")).toBe(false);
    expect(hasReturningClause("INSERT INTO t (a) VALUES (?) /* RETURNING id */")).toBe(false);
    expect(hasReturningClause("INSERT INTO t (a) VALUES ($$RETURNING$$)")).toBe(false);
    expect(hasReturningClause("SELECT returning_value FROM t")).toBe(false);
    expect(hasReturningClause("SELECT t.returning FROM t")).toBe(false);
  });
});

describe("isInsertStatement", () => {
  it("detects leading INSERT keyword ignoring whitespace and comments", () => {
    expect(isInsertStatement("INSERT INTO t VALUES (?)")).toBe(true);
    expect(isInsertStatement("  \n\t insert into t values (?)")).toBe(true);
    expect(isInsertStatement("-- note\n/* block /* nested */ */ INSERT INTO t VALUES (?)")).toBe(
      true,
    );
  });

  it("returns false for non-INSERT statements and empty/comment-only SQL", () => {
    expect(isInsertStatement("SELECT 1")).toBe(false);
    expect(isInsertStatement("UPDATE t SET a = 1")).toBe(false);
    expect(isInsertStatement("DELETE FROM t")).toBe(false);
    expect(isInsertStatement('"INSERT" INTO t')).toBe(false);
    expect(isInsertStatement("-- INSERT INTO t")).toBe(false);
    expect(isInsertStatement("   ")).toBe(false);
  });
});

describe("stripTrailingSemicolon", () => {
  it("strips a single trailing semicolon along with surrounding whitespace and comments", () => {
    expect(stripTrailingSemicolon("INSERT INTO t (a) VALUES ($1);")).toBe(
      "INSERT INTO t (a) VALUES ($1)",
    );
    expect(stripTrailingSemicolon("INSERT INTO t (a) VALUES ($1)  ; \n\t ")).toBe(
      "INSERT INTO t (a) VALUES ($1)",
    );
    expect(stripTrailingSemicolon("INSERT INTO t (a) VALUES ($1) /* before */ ; -- after\n")).toBe(
      "INSERT INTO t (a) VALUES ($1)",
    );
    expect(
      stripTrailingSemicolon("INSERT INTO t (a) VALUES ($1) ; /* outer /* nested ; */ */"),
    ).toBe("INSERT INTO t (a) VALUES ($1)");
  });

  it("strips trailing whitespace and comments even when no semicolon is present", () => {
    expect(stripTrailingSemicolon("INSERT INTO t (a) VALUES ($1)")).toBe(
      "INSERT INTO t (a) VALUES ($1)",
    );
    expect(stripTrailingSemicolon("INSERT INTO t (a) VALUES ($1)   -- trailing note")).toBe(
      "INSERT INTO t (a) VALUES ($1)",
    );
    expect(stripTrailingSemicolon("INSERT INTO t (a) VALUES ($1) /* comment; */  ")).toBe(
      "INSERT INTO t (a) VALUES ($1)",
    );
  });

  it("strips at most one trailing semicolon", () => {
    expect(stripTrailingSemicolon("INSERT INTO t (a) VALUES ($1);;")).toBe(
      "INSERT INTO t (a) VALUES ($1);",
    );
    expect(stripTrailingSemicolon("INSERT INTO t (a) VALUES ($1) ; ; ")).toBe(
      "INSERT INTO t (a) VALUES ($1) ;",
    );
  });

  it("preserves semicolons inside literals and quoted identifiers", () => {
    expect(stripTrailingSemicolon("SELECT ';'")).toBe("SELECT ';'");
    expect(stripTrailingSemicolon("SELECT E'a\\';'")).toBe("SELECT E'a\\';'");
    expect(stripTrailingSemicolon("SELECT $$;$$")).toBe("SELECT $$;$$");
    expect(stripTrailingSemicolon("SELECT $tag$;$tag$")).toBe("SELECT $tag$;$tag$");
    expect(stripTrailingSemicolon('SELECT "col;"')).toBe('SELECT "col;"');
    expect(stripTrailingSemicolon("INSERT INTO t (a) VALUES (';');")).toBe(
      "INSERT INTO t (a) VALUES (';')",
    );
  });

  it("handles empty, whitespace-only, comment-only, and lone-semicolon inputs", () => {
    expect(stripTrailingSemicolon("")).toBe("");
    expect(stripTrailingSemicolon("   \n\t  ")).toBe("");
    expect(stripTrailingSemicolon("-- comment only")).toBe("");
    expect(stripTrailingSemicolon(";")).toBe("");
    expect(stripTrailingSemicolon("  ;  -- end")).toBe("");
  });
});

describe("openPostgresStorage tenantId validation", () => {
  it("synchronously rejects empty, whitespace-only, and NUL-containing tenantId without connecting", () => {
    for (const invalidTenantId of ["", "   ", "\t\n", "a\0b"]) {
      expect(() => openPostgresStorage({ tenantId: invalidTenantId })).toThrow(RangeError);
    }
  });
});
