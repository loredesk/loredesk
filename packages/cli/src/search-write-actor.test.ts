import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { openDesk, SearchOutputSchema, WriteOutputSchema } from "@loredesk/core";
import { startNodeServer } from "@loredesk/server";
import { afterEach, describe, expect, it } from "vitest";
import { type CliIo, formatHelp, parseCliArgs, runCli } from "./index.js";

function captureCli(
  argv: string[],
  options: {
    env?: Record<string, string | undefined>;
    stdin?: CliIo["stdin"];
    signal?: AbortSignal;
  } = {},
) {
  let stdout = "";
  let stderr = "";
  const promise = runCli(argv, {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
    ...(options.env !== undefined ? { env: options.env } : { env: {} }),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  return promise.then((code) => ({ code, stdout, stderr }));
}

describe("loredesk CLI search, write (#135) and actor --name (#136)", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("documents search, write, and actor add --name in --help and parses flags cleanly", () => {
    const help = formatHelp();
    expect(help).toContain("loredesk search <query>");
    expect(help).toContain("loredesk write <id>");
    expect(help).toContain("loredesk actor add <id>");
    expect(help).toContain("--name <display-name>");
    expect(help).toContain("--type <type>");
    expect(help).toContain("--limit <n>");
    expect(help).toContain("--title <title>");
    expect(help).toContain("--body <text>");
    expect(help).toContain("--file <path>");
    expect(help).toContain("--tags <t1,t2,...>");
    expect(help).toContain("--status <status>");

    // --status remains boolean on `sleep` (even when options precede the command)
    const sleepParsed = parseCliArgs(["--db", "./lore.db", "sleep", "--status"], {});
    expect(sleepParsed.command).toBe("sleep");
    expect(sleepParsed.flags.status).toBe(true);
    expect(sleepParsed.flags.conceptStatus).toBeUndefined();

    // --status is a string enum on `write`
    const writeParsed = parseCliArgs(
      [
        "--as",
        "agent:bot",
        "write",
        "notes/hello",
        "--title",
        "Hello",
        "--type",
        "Note",
        "--tags",
        "alpha, beta, alpha, ",
        "--status",
        "draft",
        "--body",
        "Body text",
      ],
      {},
    );
    expect(writeParsed.command).toBe("write");
    expect(writeParsed.positionals).toEqual(["notes/hello"]);
    expect(writeParsed.flags.status).toBe(false);
    expect(writeParsed.flags.conceptStatus).toBe("draft");
    expect(writeParsed.flags.tags).toEqual(["alpha", "beta"]);
    expect(writeParsed.flags.title).toBe("Hello");
    expect(writeParsed.flags.type).toBe("Note");
    expect(writeParsed.flags.body).toBe("Body text");

    // Validation errors for --limit and --status
    expect(() => parseCliArgs(["search", "foo", "--limit", "0"], {})).toThrow(/Invalid --limit/);
    expect(() => parseCliArgs(["search", "foo", "--limit", "51"], {})).toThrow(/Invalid --limit/);
    expect(() => parseCliArgs(["search", "foo", "--limit", "abc"], {})).toThrow(/Invalid --limit/);
    expect(() => parseCliArgs(["write", "notes/a", "--status", "invalid"], {})).toThrow(
      /Invalid --status/,
    );
  });

  it("supports loredesk write (body, file, stdin, create & update) and loredesk search in --db mode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-search-write-local-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    // 1. Create concept with --body, --title, --type, --tags, --status, --as, --json
    const createJson = await captureCli([
      "write",
      "company/pricing",
      "--title",
      "Pricing Policy",
      "--type",
      "Policy",
      "--tags",
      "sales, pricing, q4",
      "--status",
      "published",
      "--body",
      "Standard discount cap is 10 percent. See [Missing](missing.md).",
      "--as",
      "human:alice",
      "--db",
      dbPath,
      "--json",
    ]);
    expect(createJson.code).toBe(0);
    const created = WriteOutputSchema.parse(JSON.parse(createJson.stdout));
    expect(created).toEqual({
      id: "company/pricing",
      version: 1,
      status: "published",
      broken_links: ["company/missing"],
    });

    // 2. Update same concept via --file, omitting --type and --tags so existing values persist
    const bodyFile = join(dir, "pricing-v2.md");
    await writeFile(
      bodyFile,
      "Enterprise discount cap is 15 percent with VP approval.\nSee [Missing](missing.md).\n",
      "utf8",
    );
    const updateFile = await captureCli([
      "write",
      "company/pricing",
      "--file",
      bodyFile,
      "--as",
      "agent:sales",
      "--db",
      dbPath,
    ]);
    expect(updateFile.code).toBe(0);
    expect(updateFile.stdout).toBe("Wrote company/pricing v2 (published)\n");
    expect(updateFile.stderr).toContain("warning: broken link(s): company/missing");

    // 3. Create another concept via piped Readable stdin (default type Concept)
    const stdinStream = Readable.from(["Runbook for production ", "incident response.\n"]);
    const createStdin = await captureCli(
      [
        "write",
        "ops/runbook",
        "--title",
        "Incident Runbook",
        "--as",
        "human:bob",
        "--db",
        dbPath,
        "--json",
      ],
      { stdin: stdinStream },
    );
    expect(createStdin.code).toBe(0);
    expect(WriteOutputSchema.parse(JSON.parse(createStdin.stdout))).toEqual({
      id: "ops/runbook",
      version: 1,
      status: "published",
      broken_links: [],
    });

    // 4. Create a draft concept with --file - (explicit stdin)
    const createDraft = await captureCli(
      [
        "write",
        "company/pricing-draft",
        "--title",
        "Draft Pricing Notes",
        "--type",
        "Policy",
        "--status",
        "draft",
        "--file",
        "-",
        "--as",
        "agent:sales",
        "--db",
        dbPath,
      ],
      { stdin: "Experimental 20 percent discount tier." },
    );
    expect(createDraft.code).toBe(0);
    expect(createDraft.stdout).toBe("Wrote company/pricing-draft v1 (draft)\n");

    // Verify persisted state & actor attribution via core
    const desk = await openDesk({ path: dbPath });
    try {
      const read = await desk.changes.read({ ids: ["company/pricing", "ops/runbook"] });
      const pricing = read.concepts.find((c) => c.id === "company/pricing");
      expect(pricing).toMatchObject({
        id: "company/pricing",
        type: "Policy",
        title: "Pricing Policy",
        tags: ["sales", "pricing", "q4"],
        status: "published",
        author: "agent:sales",
        version: 2,
      });
      const history = await desk.changes.history("company/pricing");
      expect(history.map((h) => ({ v: h.version, actor: h.actor }))).toEqual([
        { v: 2, actor: "agent:sales" },
        { v: 1, actor: "human:alice" },
      ]);
      const runbook = read.concepts.find((c) => c.id === "ops/runbook");
      expect(runbook).toMatchObject({
        id: "ops/runbook",
        type: "Concept",
        title: "Incident Runbook",
        author: "human:bob",
        body: "Runbook for production incident response.\n",
      });
    } finally {
      await desk.close();
    }

    // 5. Search in text and --json modes, with --type, --limit, and --include-drafts
    const searchText = await captureCli(["search", "discount", "approval", "--db", dbPath]);
    expect(searchText.code).toBe(0);
    expect(searchText.stdout).toContain("1. company/pricing  [Policy]  Pricing Policy");
    expect(searchText.stdout).toContain("Enterprise discount cap");
    expect(searchText.stdout).not.toContain("company/pricing-draft");

    const searchWithDrafts = await captureCli([
      "search",
      "discount",
      "--type",
      "Policy",
      "--include-drafts",
      "--db",
      dbPath,
      "--json",
    ]);
    expect(searchWithDrafts.code).toBe(0);
    const parsedAll = SearchOutputSchema.parse(JSON.parse(searchWithDrafts.stdout));
    expect(parsedAll.hits.length).toBe(2);
    expect(parsedAll.hits.every((h) => h.type === "Policy")).toBe(true);

    const searchLimited = await captureCli([
      "search",
      "discount",
      "--include-drafts",
      "--limit",
      "1",
      "--db",
      dbPath,
      "--json",
    ]);
    expect(searchLimited.code).toBe(0);
    const parsedLimited = SearchOutputSchema.parse(JSON.parse(searchLimited.stdout));
    expect(parsedLimited.hits.length).toBe(1);

    const searchTypeMismatch = await captureCli([
      "search",
      "discount",
      "--type",
      "Runbook",
      "--db",
      dbPath,
    ]);
    expect(searchTypeMismatch.code).toBe(0);
    expect(searchTypeMismatch.stdout).toBe("No matching concepts found.\n");
  });

  it("enforces --agent-writes and ACL rules for search and write in --db mode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-acl-draft-local-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    // Seed concepts and ACL rules
    const desk = await openDesk({ path: dbPath });
    try {
      await desk.actors.addActor("agent:bot");
      await desk.actors.addActor("human:owner");
      await desk.acl.set("agent:bot", "secret", "none");
      await desk.acl.set("agent:bot", "docs", "read");
      await desk.changes.write("human:owner", {
        id: "secret/roadmap",
        type: "Note",
        title: "Secret Quantum Roadmap",
        body: "Quantum launch plan.",
      });
      await desk.changes.write("human:owner", {
        id: "docs/handbook",
        type: "Guide",
        title: "Quantum Handbook",
        body: "Public quantum handbook.",
      });
      await desk.changes.write("human:owner", {
        id: "public/published-note",
        type: "Note",
        title: "Published Note",
        body: "Original published content.",
      });
    } finally {
      await desk.close();
    }

    // 1. Search with ACL hides secret/ for agent:bot, shows both for human:owner
    const botSearch = await captureCli([
      "search",
      "quantum",
      "--as",
      "agent:bot",
      "--db",
      dbPath,
      "--json",
    ]);
    expect(botSearch.code).toBe(0);
    const botHits = SearchOutputSchema.parse(JSON.parse(botSearch.stdout)).hits;
    expect(botHits.map((h) => h.id)).toEqual(["docs/handbook"]);

    const ownerSearch = await captureCli([
      "search",
      "quantum",
      "--as",
      "human:owner",
      "--db",
      dbPath,
      "--json",
    ]);
    expect(ownerSearch.code).toBe(0);
    const ownerHits = SearchOutputSchema.parse(JSON.parse(ownerSearch.stdout)).hits;
    expect(ownerHits.map((h) => h.id).sort()).toEqual(["docs/handbook", "secret/roadmap"]);

    // 2. Write rejected by ACL: `none` -> NOT_FOUND, `read` -> FORBIDDEN
    const writeHidden = await captureCli([
      "write",
      "secret/roadmap",
      "--body",
      "attempted overwrite",
      "--as",
      "agent:bot",
      "--db",
      dbPath,
    ]);
    expect(writeHidden.code).toBe(1);
    expect(writeHidden.stderr).toContain("error [NOT_FOUND]");

    const writeReadOnly = await captureCli([
      "write",
      "docs/handbook",
      "--body",
      "attempted edit",
      "--as",
      "agent:bot",
      "--db",
      dbPath,
    ]);
    expect(writeReadOnly.code).toBe(1);
    expect(writeReadOnly.stderr).toContain("error [FORBIDDEN]");

    // 3. --agent-writes draft enforcement for agent vs human
    const agentDraftDefault = await captureCli([
      "write",
      "public/agent-note",
      "--body",
      "Draft by agent",
      "--as",
      "agent:bot",
      "--agent-writes",
      "draft",
      "--db",
      dbPath,
      "--json",
    ]);
    expect(agentDraftDefault.code).toBe(0);
    expect(WriteOutputSchema.parse(JSON.parse(agentDraftDefault.stdout))).toMatchObject({
      id: "public/agent-note",
      version: 1,
      status: "draft",
    });

    const agentPublishRejected = await captureCli([
      "write",
      "public/agent-published",
      "--body",
      "Cannot publish",
      "--status",
      "published",
      "--as",
      "agent:bot",
      "--agent-writes",
      "draft",
      "--db",
      dbPath,
    ]);
    expect(agentPublishRejected.code).toBe(1);
    expect(agentPublishRejected.stderr).toContain("error [FORBIDDEN]");

    const agentEditPublishedRejected = await captureCli([
      "write",
      "public/published-note",
      "--body",
      "Cannot edit published",
      "--as",
      "agent:bot",
      "--agent-writes",
      "draft",
      "--db",
      dbPath,
    ]);
    expect(agentEditPublishedRejected.code).toBe(1);
    expect(agentEditPublishedRejected.stderr).toContain("error [FORBIDDEN]");

    const humanCanPublish = await captureCli([
      "write",
      "public/human-published",
      "--body",
      "Human can publish",
      "--status",
      "published",
      "--as",
      "human:owner",
      "--agent-writes",
      "draft",
      "--db",
      dbPath,
      "--json",
    ]);
    expect(humanCanPublish.code).toBe(0);
    expect(WriteOutputSchema.parse(JSON.parse(humanCanPublish.stdout))).toMatchObject({
      id: "public/human-published",
      version: 1,
      status: "published",
    });
  });

  it("supports search and write via --url and LOREDESK_URL (local server, token auth, ACL, and agent-writes)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-search-write-remote-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    // Part A: Local loopback server (X-Loredesk-Actor via --as)
    const localDb = join(dir, "local-server.db");
    const localServer = await startNodeServer({
      dbPath: localDb,
      host: "127.0.0.1",
      port: 0,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => localServer.close());

    const remoteCreate = await captureCli([
      "write",
      "kb/architecture",
      "--title",
      "System Architecture",
      "--type",
      "Spec",
      "--tags",
      "arch, core",
      "--body",
      "SQLite single-file architecture with FTS5 search.",
      "--as",
      "human:architect",
      "--url",
      localServer.url,
      "--json",
    ]);
    expect(remoteCreate.code).toBe(0);
    expect(WriteOutputSchema.parse(JSON.parse(remoteCreate.stdout))).toEqual({
      id: "kb/architecture",
      version: 1,
      status: "published",
      broken_links: [],
    });

    // Update via LOREDESK_URL + stdin
    const remoteUpdate = await captureCli(
      ["write", "kb/architecture", "--as", "agent:editor", "--json"],
      {
        env: { LOREDESK_URL: localServer.url },
        stdin: "SQLite single-file architecture with FTS5 and trigram search.",
      },
    );
    expect(remoteUpdate.code).toBe(0);
    expect(WriteOutputSchema.parse(JSON.parse(remoteUpdate.stdout))).toEqual({
      id: "kb/architecture",
      version: 2,
      status: "published",
      broken_links: [],
    });

    // Verify server persisted both versions with proper actor attribution
    const history = await localServer.desk.changes.history("kb/architecture");
    expect(history.map((h) => ({ v: h.version, actor: h.actor }))).toEqual([
      { v: 2, actor: "agent:editor" },
      { v: 1, actor: "human:architect" },
    ]);

    // Search over --url and LOREDESK_URL
    const remoteSearchText = await captureCli([
      "search",
      "trigram",
      "--type",
      "Spec",
      "--limit",
      "5",
      "--url",
      localServer.url,
    ]);
    expect(remoteSearchText.code).toBe(0);
    expect(remoteSearchText.stdout).toContain("1. kb/architecture  [Spec]  System Architecture");

    const remoteSearchJson = await captureCli(["search", "trigram", "--json"], {
      env: { LOREDESK_URL: localServer.url },
    });
    expect(remoteSearchJson.code).toBe(0);
    const hits = SearchOutputSchema.parse(JSON.parse(remoteSearchJson.stdout)).hits;
    expect(hits.map((h) => h.id)).toEqual(["kb/architecture"]);

    // Part B: Token-authenticated server with agentWrites='draft' and ACL
    const tokenDb = join(dir, "token-server.db");
    const tokenServer = await startNodeServer({
      dbPath: tokenDb,
      host: "127.0.0.1",
      port: 0,
      requireToken: true,
      agentWrites: "draft",
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => tokenServer.close());

    const botActor = await tokenServer.desk.actors.addActor("agent:remote-bot", {
      withToken: true,
    });
    const humanActor = await tokenServer.desk.actors.addActor("human:remote-admin", {
      withToken: true,
    });
    const botToken = botActor.token ?? "";
    const humanToken = humanActor.token ?? "";

    await tokenServer.desk.acl.set("agent:remote-bot", "secret", "none");
    await tokenServer.desk.acl.set("agent:remote-bot", "docs", "read");
    await tokenServer.desk.changes.write("human:remote-admin", {
      id: "secret/keys",
      type: "Note",
      title: "Vault Keys",
      body: "Top secret vault nebula.",
    });
    await tokenServer.desk.changes.write("human:remote-admin", {
      id: "docs/public-nebula",
      type: "Guide",
      title: "Nebula Guide",
      body: "Public nebula guide.",
    });

    // Missing token rejected with UNAUTHORIZED
    const unauthSearch = await captureCli(["search", "nebula", "--url", tokenServer.url]);
    expect(unauthSearch.code).toBe(1);
    expect(unauthSearch.stderr).toContain("error [UNAUTHORIZED]");

    const unauthWrite = await captureCli([
      "write",
      "public/unauth",
      "--body",
      "nope",
      "--url",
      tokenServer.url,
    ]);
    expect(unauthWrite.code).toBe(1);
    expect(unauthWrite.stderr).toContain("error [UNAUTHORIZED]");

    // ACL enforced on remote search
    const botRemoteSearch = await captureCli([
      "search",
      "nebula",
      "--url",
      tokenServer.url,
      "--token",
      botToken,
      "--json",
    ]);
    expect(botRemoteSearch.code).toBe(0);
    expect(
      SearchOutputSchema.parse(JSON.parse(botRemoteSearch.stdout)).hits.map((h) => h.id),
    ).toEqual(["docs/public-nebula"]);

    // ACL enforced on remote write (none -> NOT_FOUND, read -> FORBIDDEN)
    const botWriteHidden = await captureCli([
      "write",
      "secret/keys",
      "--body",
      "blocked",
      "--url",
      tokenServer.url,
      "--token",
      botToken,
    ]);
    expect(botWriteHidden.code).toBe(1);
    expect(botWriteHidden.stderr).toContain("error [NOT_FOUND]");

    const botWriteReadOnly = await captureCli([
      "write",
      "docs/public-nebula",
      "--body",
      "blocked",
      "--url",
      tokenServer.url,
      "--token",
      botToken,
    ]);
    expect(botWriteReadOnly.code).toBe(1);
    expect(botWriteReadOnly.stderr).toContain("error [FORBIDDEN]");

    // Server agentWrites='draft' enforced on remote write
    const botPublishDenied = await captureCli([
      "write",
      "public/bot-pub",
      "--body",
      "cannot publish",
      "--status",
      "published",
      "--url",
      tokenServer.url,
      "--token",
      botToken,
    ]);
    expect(botPublishDenied.code).toBe(1);
    expect(botPublishDenied.stderr).toContain("error [FORBIDDEN]");

    const botDraftOk = await captureCli([
      "write",
      "public/bot-draft",
      "--body",
      "draft allowed",
      "--url",
      tokenServer.url,
      "--token",
      botToken,
      "--json",
    ]);
    expect(botDraftOk.code).toBe(0);
    expect(WriteOutputSchema.parse(JSON.parse(botDraftOk.stdout))).toMatchObject({
      id: "public/bot-draft",
      version: 1,
      status: "draft",
    });

    const humanPublishOk = await captureCli([
      "write",
      "public/admin-pub",
      "--body",
      "admin can publish",
      "--status",
      "published",
      "--url",
      tokenServer.url,
      "--token",
      humanToken,
      "--json",
    ]);
    expect(humanPublishOk.code).toBe(0);
    expect(WriteOutputSchema.parse(JSON.parse(humanPublishOk.stdout))).toMatchObject({
      id: "public/admin-pub",
      version: 1,
      status: "published",
    });
  });

  it("reports helpful usage and validation errors for search and write", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-search-write-errors-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    // Missing / blank query
    const noQuery = await captureCli(["search", "--db", dbPath]);
    expect(noQuery.code).toBe(1);
    expect(noQuery.stderr).toContain("Usage: loredesk search <query>");

    const blankQuery = await captureCli(["search", "   ", "--db", dbPath]);
    expect(blankQuery.code).toBe(1);
    expect(blankQuery.stderr).toContain("Usage: loredesk search <query>");

    // Empty --type
    const emptySearchType = await captureCli(["search", "hello", "--type", "  ", "--db", dbPath]);
    expect(emptySearchType.code).toBe(1);
    expect(emptySearchType.stderr).toContain("Invalid --type value");

    // Missing id / extra positional
    const noId = await captureCli(["write", "--body", "hi", "--db", dbPath]);
    expect(noId.code).toBe(1);
    expect(noId.stderr).toContain("Usage: loredesk write <id>");

    const extraPos = await captureCli(["write", "a/b", "extra", "--body", "hi", "--db", dbPath]);
    expect(extraPos.code).toBe(1);
    expect(extraPos.stderr).toContain("Usage: loredesk write <id>");

    // Invalid concept id
    const badId = await captureCli(["write", "Bad ID!", "--body", "hi", "--db", dbPath]);
    expect(badId.code).toBe(1);
    expect(badId.stderr).toContain("error [INVALID_ID]");

    // Missing body (no stdin, and TTY stdin)
    const noBody = await captureCli(["write", "notes/a", "--db", dbPath]);
    expect(noBody.code).toBe(1);
    expect(noBody.stderr).toContain("Missing concept body");

    const ttyStream = Object.assign(Readable.from([]), { isTTY: true });
    const ttyNoBody = await captureCli(["write", "notes/a", "--db", dbPath], { stdin: ttyStream });
    expect(ttyNoBody.code).toBe(1);
    expect(ttyNoBody.stderr).toContain("Missing concept body");

    // Combining --body and --file
    const bothBodyAndFile = await captureCli([
      "write",
      "notes/a",
      "--body",
      "inline",
      "--file",
      join(dir, "f.md"),
      "--db",
      dbPath,
    ]);
    expect(bothBodyAndFile.code).toBe(1);
    expect(bothBodyAndFile.stderr).toContain("Cannot combine --body and --file");

    // Missing --file target
    const missingFile = await captureCli([
      "write",
      "notes/a",
      "--file",
      join(dir, "does-not-exist.md"),
      "--db",
      dbPath,
    ]);
    expect(missingFile.code).toBe(1);
    expect(missingFile.stderr).toContain("Cannot read --file");

    // Invalid actor id
    const badActor = await captureCli([
      "write",
      "notes/a",
      "--body",
      "hi",
      "--as",
      "notanactor",
      "--db",
      dbPath,
    ]);
    expect(badActor.code).toBe(1);
    expect(badActor.stderr).toContain("error [INVALID_ID]");
  });

  it("persists optional --name on actor add (with slug fallback) and shows names in actor list text and --json (#136)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-actor-name-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    // 1. actor add with --name
    const addNamed = await captureCli([
      "actor",
      "add",
      "human:alice",
      "--name",
      "Alice Smith",
      "--db",
      dbPath,
    ]);
    expect(addNamed.code).toBe(0);
    expect(addNamed.stdout).toBe("Added actor human:alice (Alice Smith)\n");

    // 2. actor add without --name falls back to actor slug
    const addDefault = await captureCli(["actor", "add", "agent:triage", "--db", dbPath]);
    expect(addDefault.code).toBe(0);
    expect(addDefault.stdout).toBe("Added actor agent:triage (triage)\n");

    // 3. actor add with --name, --print-token, --role, and --json
    const addFull = await captureCli([
      "actor",
      "add",
      "agent:night-owl",
      "--name",
      "Night Owl Sleeper",
      "--print-token",
      "--role",
      "sleeper",
      "--db",
      dbPath,
      "--json",
    ]);
    expect(addFull.code).toBe(0);
    const fullParsed = JSON.parse(addFull.stdout) as {
      id: string;
      name: string;
      has_token: boolean;
      token?: string;
      roles?: string[];
    };
    expect(fullParsed).toMatchObject({
      id: "agent:night-owl",
      name: "Night Owl Sleeper",
      has_token: true,
      roles: ["sleeper"],
    });
    expect(fullParsed.token).toMatch(/^ld_/);

    // 4. Re-running actor add without --name preserves existing custom display name
    const preserveName = await captureCli(["actor", "add", "human:alice", "--db", dbPath]);
    expect(preserveName.code).toBe(0);
    expect(preserveName.stdout).toBe("Added actor human:alice (Alice Smith)\n");

    // 5. Re-running actor add with a new --name updates the persisted display name
    const updateName = await captureCli([
      "actor",
      "add",
      "human:alice",
      "--name",
      "Alice Johnson",
      "--db",
      dbPath,
    ]);
    expect(updateName.code).toBe(0);
    expect(updateName.stdout).toBe("Added actor human:alice (Alice Johnson)\n");

    // 6. Blank --name is rejected
    const blankName = await captureCli([
      "actor",
      "add",
      "agent:blank",
      "--name",
      "   ",
      "--db",
      dbPath,
    ]);
    expect(blankName.code).toBe(1);
    expect(blankName.stderr).toContain("Invalid --name value");

    // 7. actor list text output displays persisted names and token badges
    const listText = await captureCli(["actor", "list", "--db", dbPath]);
    expect(listText.code).toBe(0);
    expect(listText.stdout).toBe(
      `${[
        "agent:night-owl\tNight Owl Sleeper [token]",
        "agent:triage\ttriage",
        "human:alice\tAlice Johnson",
      ].join("\n")}\n`,
    );

    // 8. actor list --json includes name for every actor
    const listJson = await captureCli(["actor", "list", "--db", dbPath, "--json"]);
    expect(listJson.code).toBe(0);
    const parsedList = JSON.parse(listJson.stdout) as {
      actors: { id: string; kind: string; name: string; has_token: boolean }[];
    };
    expect(
      parsedList.actors.map((a) => ({
        id: a.id,
        kind: a.kind,
        name: a.name,
        has_token: a.has_token,
      })),
    ).toEqual([
      { id: "agent:night-owl", kind: "agent", name: "Night Owl Sleeper", has_token: true },
      { id: "agent:triage", kind: "agent", name: "triage", has_token: false },
      { id: "human:alice", kind: "human", name: "Alice Johnson", has_token: false },
    ]);
  });
});
