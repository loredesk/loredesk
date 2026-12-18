-- Loredesk schema v0.2, part 9: path-prefix access control (ACL) per actor.
-- Never edit a migration after release; add a new numbered file instead.

CREATE TABLE acl (
  actor       TEXT NOT NULL REFERENCES actors(id),
  prefix      TEXT NOT NULL,
  access      TEXT NOT NULL CHECK (access IN ('none','read','write')),
  PRIMARY KEY (actor, prefix)
);
