# Importers

Import an existing **Obsidian** vault, **Notion** Markdown & CSV export, or **Confluence** HTML space export directly into a Loredesk desk — offline, with no API key needed, and as a single revertible change.

```bash
loredesk import <path> --from <okf|obsidian|notion|confluence>
```

- `--from okf` is the default and imports an OKF bundle or plain Markdown folder (folder-only, unchanged).
- `--from obsidian`, `--from notion`, and `--from confluence` accept either a local **folder** or a local **`.zip`** file.
- Existing import flags (`--on-existing skip|update|error`, `--default-type <Type>`, `--log <message>`, `--as <actor>`, `--db <path>`, `--json`) work identically across all sources.
- Imported concepts receive status `published` by default (matching the OKF importer), so if you serve the desk with `--public-read`, imported concepts are immediately visible on `/p` and listed in `/sitemap.xml`.
- Nothing is written to disk during conversion: files are converted in memory and passed through `ChangeService` in one transaction.

---

## Obsidian

Point Loredesk at your vault folder (or a `.zip` of it):

```bash
loredesk import ./my-obsidian-vault --from obsidian --as human:patryk
```

### What is mapped

- **Concept IDs:** derived deterministically from note paths (ASCII-folded, lowercased, `[a-z0-9-_]`, with OKF-reserved segments `index`/`log` suffixed as `index-page`/`log-page` and collisions resolved as `-2`, `-3`, …).
- **Frontmatter & tags:**
  - `type` is preserved when present (otherwise `--default-type`, default `Concept`).
  - `title` is preserved when present (otherwise derived from the note filename without `.md`).
  - `tags` / `tag` (YAML list or comma/whitespace string, with leading `#` stripped) and inline `#tags` in the body (outside code spans/blocks, headings, and URLs) are combined into OKF `tags`.
  - `aliases` / `alias` are preserved in `extra` and used to resolve wikilinks.
  - All other frontmatter keys survive verbatim in `extra`.
- **Links:** Obsidian wikilinks (`[[Note]]`, `[[Note|Label]]`, `[[Note#Heading|Label]]`, `[[folder/Note]]`, `[[Note.md]]`) and note embeds (`![[Note]]`) are resolved Obsidian-style (exact path → basename → alias, case-insensitive) and rewritten to standard relative `.md` links so Loredesk indexes them in the link graph. Unresolved wikilinks become relative `.md` links that surface as `BROKEN_LINK` warnings without failing the import. Links inside fenced code blocks or inline code spans are untouched.
- **Attachments:** embeds like `![[diagram.png]]` or `![](assets/diagram.png)` become inline `[attachment: diagram.png]` placeholders, and the binary files are reported in `skipped_sources`.

### What is skipped

- Hidden files and folders (`.obsidian`, `.trash`, `.git`, `.DS_Store`).
- `.canvas` files (`Obsidian .canvas file is not imported`).
- Binary attachments (`attachment (binary files are not imported)`).

---

## Notion

In Notion, choose **Export → Markdown & CSV** (include subpages). You can pass either the unzipped folder or the downloaded `.zip` directly — Loredesk automatically unpacks Notion's one-level nested `Export-…-Part-1.zip` archives:

```bash
loredesk import ./Export-abcd1234.zip --from notion --as human:patryk
```

### What is mapped

- **Concept IDs & hierarchy:** Notion's trailing 32-hex ID suffixes (`Page Title 0123456789abcdef0123456789abcdef.md`) are stripped from every file and folder segment. Child pages nest under their parent's concept ID (`engineering-handbook/onboarding-checklist`).
- **Titles & database row properties:** the leading `# Title` heading becomes `title` (and is removed from the body). Leading `Key: Value` property blocks right after the title on database row pages are mapped to `extra.notion`, with `Tags`/`Tag` mapped into OKF `tags`.
- **CSV databases:** each `.csv` becomes a concept (with `--default-type`, default `Concept`) whose body is a GFM Markdown table parsed per RFC 4180 (supporting quoted commas, quotes, and newlines). Cell content is sanitized for GFM tables (`\` and `|` escaped, newlines collapsed, raw HTML tags/event handlers and unsafe Markdown links/autolinks/anchors neutralized). When a matching row folder exists, cells in the first (title) column link to the corresponding row concept. When both `<Database>.csv` and `<Database>_all.csv` exist, `_all.csv` is imported and the partial `.csv` is skipped.
- **Links:** URL-encoded relative links (`Other%20Page%200123….md`, `../Parent….md`) are rewritten to relative `.md` links; external URLs (including `notion.so`) are preserved.

### What is skipped

- Notion HTML exports (`.html` / `.htm`): reported with `Notion HTML export is not supported, export as Markdown & CSV`.
- Binary attachments (images, PDFs, etc.): replaced inline with `[attachment: <name>]` and reported in `skipped_sources`.
- Superseded `.csv` files when a matching `_all.csv` is present.
- Oversized `.csv` files exceeding **256** columns, **200,000** rows, or **1,000,000** cells: skipped individually into `skipped_sources` (naming the exceeded limit) without aborting the rest of the import.

---

## Confluence

In Confluence Data Center / Server, export a space via **Space tools → Content Tools → Export → HTML**, then import the folder or `.zip`:

```bash
loredesk import ./ENG-space-export.zip --from confluence --as human:patryk
```

### What is mapped

- **Space home (`index.html`):** becomes the space home concept using the slugified space name (e.g. `eng`), never the OKF-reserved ID `index`.
- **Titles & hierarchy:** titles come from `<title>` (stripping `SPACE : `) or `#title-text`. Breadcrumbs (`ol#breadcrumbs`, excluding the space home breadcrumb) determine each page's parent path (`architecture/auth-design`). Page labels (when present) map to OKF `tags`.
- **HTML → Markdown:** `#main-content` (fallback `<body>`) is converted using Loredesk's built-in safe HTML converter supporting headings, paragraphs, emphasis, inline/fenced code, blockquotes, nested lists, and GFM tables. Confluence page metadata banners (`#page-metadata-*`) and the trailing `Attachments:` section are stripped so concept bodies stay clean.
- **Links:** internal links to `<Title>_<pageId>.html` or `<pageId>.html` (with optional `#anchor`) are rewritten to relative `.md` links. External `http(s)` and `mailto:` links are preserved.

### What is skipped

- Confluence UI chrome directories (`styles/`, `images/`) are skipped silently.
- User attachments under `attachments/` (and other non-HTML files) are replaced inline with `[attachment: <name>]` and reported in `skipped_sources`.

---

## Output, idempotency, and reverting

In text mode, `loredesk import` prints the usual summary line on stdout, followed by one stderr line per skipped source item (`skipped <path>: <reason>`) and any warnings (`warning [CODE] <path>: <message>`). With `--json`, the output includes `skipped_sources: [{ path, reason }]` alongside all standard `ImportResult` fields.

- **Idempotent re-imports:** because concept IDs are deterministic from source paths, re-importing an unchanged source with `--on-existing update` produces `created: 0, updated: 0, unchanged: N` and creates no new change row. (In the CLI, `--on-existing` defaults to `skip`; pass `--on-existing update` to refresh existing concepts.)
- **One-command revert:** every import commits as a single `kind = 'import'` change (`c-N`, default message `import <source> <label>`). Undo the entire import in one command:

```bash
loredesk revert c-1
```

---

## Safety and limits

Importers run completely offline and never execute imported content:

- **Sanitization:** `<script>`, `<style>`, `<iframe>`, `<object>`, `<embed>`, `<noscript>`, `<template>`, `<svg>`, and `<form>` elements (with their contents; unclosed dangerous tags drop to end of text), all `on*` event-handler attributes, `srcdoc`, and unsafe URLs are stripped in linear time by repeating the O(n) pass until a fixpoint is reached (capped at **8** passes; if the cap is reached while the last pass still mutated the output, every remaining `<` is escaped to `&lt;` so deeply nested tags like `<scr<script>…</script>ipt>` cannot reassemble into live HTML). Unified URL safety (applied across Markdown links including `[x](<url>)`, autolinks, raw `<a>`/`<img>` tags, Confluence HTML links/images/text nodes, and Notion CSV cells) decodes named/numeric HTML entities (with and without `;`) and bounded percent-encoding, strips whitespace/control characters, and reduces unsafe schemes (`javascript:`, `vbscript:`, `data:`, etc.), protocol-relative `//` URLs, and backslash-containing relative URLs to plain text while preserving `http:`, `https:`, `mailto:` (links only), safe relative paths, and `#anchors`. During Confluence HTML→Markdown conversion, text nodes and attribute-derived text (such as image `alt`) outside `<code>`/`<pre>` also have unsafe Markdown link/image syntax neutralized and `<` backslash-escaped (`\<`) so entity-encoded tags or autolinks (e.g. `&lt;script&gt;`, `&lt;b&gt;`, `&lt;javascript:...&gt;`) are stored as literal CommonMark text while code spans and code macros stay verbatim. The HTML parser caps element nesting depth at **512** (flattening deeper content) and traverses/renders iteratively so deeply nested HTML never overflows the call stack.
- **Filesystem & ZIP safety:** folder walks use `lstat` and never follow symlinks (reported as `symlink not followed`). ZIP archives are read in memory with zip-slip checks (rejecting `..`, absolute paths, Windows drive paths, NUL bytes, and symlink entries), normalized duplicate-path deduplication (keeping the first copy under its base ID and reporting later duplicates such as `./dup.md`, `a//dup.md`, or `a\dup.md` in `skipped_sources`), duplicate local-header offset skipping (`duplicate local header offset`), declared uncompressed-size enforcement (`declared size mismatch`, keeping CRC-32 verification), encrypted/unsupported method checks, and bounded `maxOutputLength` deflate zip-bomb protection where every inflated byte (including aborted or skipped entries) counts against the global total-size budget. For nested Notion part zips, the outer archive and all inner part archives share one cumulative budget.
- **Resource caps:** max **20,000** imported files, **40,000** processed ZIP central-directory entries (counting all entries including skipped, unsafe, duplicate, directory, and hidden entries), **32 MiB** per file, and **256 MiB** total uncompressed/inflated bytes per import; Notion CSV files are capped at **256** columns, **200,000** rows, and **1,000,000** cells (oversized CSVs are skipped individually).
