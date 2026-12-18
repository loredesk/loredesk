-- Loredesk PostgreSQL schema v0.2, part 9: path-prefix access control (ACL) per actor.
-- Never edit a migration after release; add a new numbered file instead.

CREATE TABLE acl (
  actor       TEXT COLLATE "C" NOT NULL REFERENCES actors(id),
  prefix      TEXT COLLATE "C" NOT NULL,
  access      TEXT COLLATE "C" NOT NULL CHECK (access IN ('none','read','write')),
  PRIMARY KEY (actor, prefix)
);
