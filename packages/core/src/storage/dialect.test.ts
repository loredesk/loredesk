import { describe, expect, it } from "vitest";
import {
  jsonArrayContains,
  jsonArrayElements,
  jsonExtractText,
  likeInsensitive,
  linksOrderColumn,
  onConflictTarget,
  stringPosition,
  sumInt,
  utf8ByteLength,
} from "./dialect.js";

describe("storage dialect helpers", () => {
  describe("jsonExtractText", () => {
    it("formats single-segment paths for sqlite and postgres", () => {
      expect(jsonExtractText("sqlite", "frontmatter", "status")).toBe(
        "json_extract(frontmatter, '$.status')",
      );
      expect(jsonExtractText("postgres", "frontmatter", "status")).toBe(
        "((frontmatter)::jsonb ->> 'status')",
      );
    });

    it("strips optional leading '$.' prefix", () => {
      expect(jsonExtractText("sqlite", "c.meta", "$.status")).toBe(
        "json_extract(c.meta, '$.status')",
      );
      expect(jsonExtractText("postgres", "c.meta", "$.status")).toBe(
        "((c.meta)::jsonb ->> 'status')",
      );
      expect(jsonExtractText("sqlite", "c.meta", "$.task.project")).toBe(
        "json_extract(c.meta, '$.task.project')",
      );
      expect(jsonExtractText("postgres", "c.meta", "$.task.project")).toBe(
        "((c.meta)::jsonb #>> '{task,project}')",
      );
    });

    it("formats multi-segment dotted and array paths for sqlite and postgres", () => {
      expect(jsonExtractText("sqlite", "frontmatter", "task.project")).toBe(
        "json_extract(frontmatter, '$.task.project')",
      );
      expect(jsonExtractText("postgres", "frontmatter", "task.project")).toBe(
        "((frontmatter)::jsonb #>> '{task,project}')",
      );
      expect(jsonExtractText("sqlite", "frontmatter", ["task", "nested_1", "key"])).toBe(
        "json_extract(frontmatter, '$.task.nested_1.key')",
      );
      expect(jsonExtractText("postgres", "frontmatter", ["task", "nested_1", "key"])).toBe(
        "((frontmatter)::jsonb #>> '{task,nested_1,key}')",
      );
      expect(jsonExtractText("postgres", "frontmatter", ["only_one"])).toBe(
        "((frontmatter)::jsonb ->> 'only_one')",
      );
    });

    it("rejects empty or invalid JSON path segments", () => {
      expect(() => jsonExtractText("sqlite", "col", "")).toThrow();
      expect(() => jsonExtractText("postgres", "col", "$.")).toThrow();
      expect(() => jsonExtractText("sqlite", "col", [])).toThrow();
      expect(() => jsonExtractText("postgres", "col", ["task", ""])).toThrow();
      expect(() => jsonExtractText("sqlite", "col", "task..project")).toThrow();
      expect(() => jsonExtractText("postgres", "col", "task.foo-bar")).toThrow();
      expect(() => jsonExtractText("sqlite", "col", "status'; DROP TABLE concepts; --")).toThrow();
      expect(() => jsonExtractText("postgres", "col", ["a", "b} c"])).toThrow();
    });
  });

  describe("jsonArrayElements", () => {
    it("uses default alias '_je' for sqlite and postgres", () => {
      expect(jsonArrayElements("sqlite", "tags")).toEqual({
        from: "json_each(tags) AS _je",
        value: "_je.value",
      });
      expect(jsonArrayElements("postgres", "tags")).toEqual({
        from: "jsonb_array_elements_text((tags)::jsonb) AS _je(value)",
        value: "_je.value",
      });
    });

    it("supports custom valid aliases", () => {
      expect(jsonArrayElements("sqlite", "c.tags", "t_elem1")).toEqual({
        from: "json_each(c.tags) AS t_elem1",
        value: "t_elem1.value",
      });
      expect(jsonArrayElements("postgres", "c.tags", "t_elem1")).toEqual({
        from: "jsonb_array_elements_text((c.tags)::jsonb) AS t_elem1(value)",
        value: "t_elem1.value",
      });
    });

    it("rejects invalid aliases", () => {
      expect(() => jsonArrayElements("sqlite", "tags", "")).toThrow();
      expect(() => jsonArrayElements("postgres", "tags", "1abc")).toThrow();
      expect(() => jsonArrayElements("sqlite", "tags", "bad-alias")).toThrow();
      expect(() => jsonArrayElements("postgres", "tags", "a; DROP TABLE concepts")).toThrow();
    });
  });

  describe("jsonArrayContains", () => {
    it("builds EXISTS subquery with default and custom valueExpr", () => {
      expect(jsonArrayContains("sqlite", "c.tags")).toBe(
        "EXISTS (SELECT 1 FROM json_each(c.tags) AS _je WHERE _je.value = ?)",
      );
      expect(jsonArrayContains("postgres", "c.tags")).toBe(
        "EXISTS (SELECT 1 FROM jsonb_array_elements_text((c.tags)::jsonb) AS _je(value) WHERE _je.value = ?)",
      );
      expect(jsonArrayContains("sqlite", "c.tags", "'urgent'")).toBe(
        "EXISTS (SELECT 1 FROM json_each(c.tags) AS _je WHERE _je.value = 'urgent')",
      );
      expect(jsonArrayContains("postgres", "c.tags", "p.tag")).toBe(
        "EXISTS (SELECT 1 FROM jsonb_array_elements_text((c.tags)::jsonb) AS _je(value) WHERE _je.value = p.tag)",
      );
    });
  });

  describe("likeInsensitive", () => {
    it("formats LIKE on sqlite and ILIKE on postgres", () => {
      expect(likeInsensitive("sqlite", "title")).toBe("title LIKE ?");
      expect(likeInsensitive("postgres", "title")).toBe("title ILIKE ?");
      expect(likeInsensitive("sqlite", "title", "'%foo%'")).toBe("title LIKE '%foo%'");
      expect(likeInsensitive("postgres", "title", "'%foo%'")).toBe("title ILIKE '%foo%'");
    });

    it("appends ESCAPE clause when escapeChar is provided", () => {
      expect(likeInsensitive("sqlite", "id", "?", "\\")).toBe("id LIKE ? ESCAPE '\\'");
      expect(likeInsensitive("postgres", "id", "?", "\\")).toBe("id ILIKE ? ESCAPE '\\'");
      expect(likeInsensitive("postgres", "id", "?", "!")).toBe("id ILIKE ? ESCAPE '!'");
    });

    it("rejects invalid escape characters", () => {
      expect(() => likeInsensitive("sqlite", "id", "?", "")).toThrow();
      expect(() => likeInsensitive("postgres", "id", "?", "ab")).toThrow();
      expect(() => likeInsensitive("postgres", "id", "?", "'")).toThrow();
    });
  });

  describe("linksOrderColumn", () => {
    it("returns rowid for sqlite and ord for postgres", () => {
      expect(linksOrderColumn("sqlite")).toBe("rowid");
      expect(linksOrderColumn("postgres")).toBe("ord");
    });
  });

  describe("stringPosition", () => {
    it("formats instr for sqlite and strpos for postgres", () => {
      expect(stringPosition("sqlite", "id", "'/'")).toBe("instr(id, '/')");
      expect(stringPosition("postgres", "id", "'/'")).toBe("strpos(id, '/')");
    });
  });

  describe("utf8ByteLength", () => {
    it("formats BLOB length for sqlite and octet_length for postgres", () => {
      expect(utf8ByteLength("sqlite", "value")).toBe("LENGTH(CAST(value AS BLOB))");
      expect(utf8ByteLength("postgres", "value")).toBe("octet_length(value)");
    });
  });

  describe("sumInt", () => {
    it("casts coalesced SUM to BIGINT on both dialects", () => {
      expect(sumInt("sqlite", "size_bytes")).toBe("CAST(COALESCE(SUM(size_bytes), 0) AS BIGINT)");
      expect(sumInt("postgres", "size_bytes")).toBe("CAST(COALESCE(SUM(size_bytes), 0) AS BIGINT)");
    });
  });

  describe("onConflictTarget", () => {
    it("formats single and composite conflict targets with leading tenant_id on postgres", () => {
      expect(onConflictTarget("sqlite", "key")).toBe("(key)");
      expect(onConflictTarget("postgres", "key")).toBe("(tenant_id, key)");
      expect(onConflictTarget("sqlite", "actor", "prefix")).toBe("(actor, prefix)");
      expect(onConflictTarget("postgres", "actor", "prefix")).toBe("(tenant_id, actor, prefix)");
    });

    it("rejects empty column lists", () => {
      expect(() => onConflictTarget("sqlite")).toThrow();
      expect(() => onConflictTarget("postgres")).toThrow();
    });
  });
});
