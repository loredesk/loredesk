-- Loredesk schema v0.2, part 1: usage stats, section descriptions, and link metadata preservation.
-- Never edit a migration after release; add a new numbered file instead.

-- Usage and importance signals for ranking and for the dream packet
CREATE TABLE concept_stats (
  concept_id        TEXT PRIMARY KEY REFERENCES concepts(id) ON DELETE CASCADE,
  reads             INTEGER NOT NULL DEFAULT 0,
  reads_since_sleep INTEGER NOT NULL DEFAULT 0,
  last_read_at      TEXT,
  cited_by_tasks    INTEGER NOT NULL DEFAULT 0,
  salience          REAL NOT NULL DEFAULT 0.5
);

-- Folder/section descriptions shown in orient and regenerated index.md
CREATE TABLE sections (
  path        TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- Preserves non-default link weight/kind across link removals and concept tombstones
-- so reverting to an earlier revision restores the link's metadata.
CREATE TABLE link_meta (
  src    TEXT NOT NULL,
  dst    TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 0.5,
  kind   TEXT,
  PRIMARY KEY (src, dst)
);

-- Backfill one concept_stats row per existing concept, including task citation counts.
INSERT OR IGNORE INTO concept_stats (concept_id, cited_by_tasks)
SELECT
  c.id,
  (
    SELECT COUNT(DISTINCT l.src)
    FROM links l
    JOIN tasks t ON t.concept_id = l.src
    WHERE l.dst = c.id AND l.src <> c.id
  )
FROM concepts c;

-- Backfill link_meta for any existing links with non-default weight or kind.
INSERT OR IGNORE INTO link_meta (src, dst, weight, kind)
SELECT src, dst, MAX(weight), MAX(kind)
FROM links
WHERE weight <> 0.5 OR kind IS NOT NULL
GROUP BY src, dst;
