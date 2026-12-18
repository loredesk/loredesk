-- Loredesk PostgreSQL schema v0.2, part 1: usage stats, section descriptions, and link metadata preservation.
-- Never edit a migration after release; add a new numbered file instead.

-- Usage and importance signals for ranking and for the dream packet
CREATE TABLE concept_stats (
  concept_id        TEXT COLLATE "C" PRIMARY KEY REFERENCES concepts(id) ON DELETE CASCADE,
  reads             BIGINT NOT NULL DEFAULT 0,
  reads_since_sleep BIGINT NOT NULL DEFAULT 0,
  last_read_at      TEXT COLLATE "C",
  cited_by_tasks    BIGINT NOT NULL DEFAULT 0,
  salience          DOUBLE PRECISION NOT NULL DEFAULT 0.5
);

-- Folder/section descriptions shown in orient and regenerated index.md
CREATE TABLE sections (
  path        TEXT COLLATE "C" PRIMARY KEY,
  description TEXT COLLATE "C" NOT NULL,
  updated_at  TEXT COLLATE "C" NOT NULL
);

-- Preserves non-default link weight/kind across link removals and concept tombstones
-- so reverting to an earlier revision restores the link's metadata.
CREATE TABLE link_meta (
  src    TEXT COLLATE "C" NOT NULL,
  dst    TEXT COLLATE "C" NOT NULL,
  weight DOUBLE PRECISION NOT NULL DEFAULT 0.5,
  kind   TEXT COLLATE "C",
  PRIMARY KEY (src, dst)
);

-- Backfill one concept_stats row per existing concept, including task citation counts.
INSERT INTO concept_stats (concept_id, cited_by_tasks)
SELECT
  c.id,
  (
    SELECT COUNT(DISTINCT l.src)
    FROM links l
    JOIN tasks t ON t.concept_id = l.src
    WHERE l.dst = c.id AND l.src <> c.id
  )
FROM concepts c
ON CONFLICT (concept_id) DO NOTHING;

-- Backfill link_meta for any existing links with non-default weight or kind.
INSERT INTO link_meta (src, dst, weight, kind)
SELECT src, dst, MAX(weight), MAX(kind)
FROM links
WHERE weight <> 0.5 OR kind IS NOT NULL
GROUP BY src, dst
ON CONFLICT (src, dst) DO NOTHING;
