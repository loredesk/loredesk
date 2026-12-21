import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CONCEPT_TYPE,
  exportBundle,
  importBundle,
  openDesk,
  parseConceptFile,
  walkMarkdownFiles,
} from "@loredesk/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatHelp,
  type InitOutput,
  listAvailableTemplates,
  loadTemplate,
  runCli,
} from "./index.js";

function captureCli(argv: string[], options: { env?: Record<string, string | undefined> } = {}) {
  let stdout = "";
  let stderr = "";
  const promise = runCli(argv, {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    ...(options.env !== undefined ? { env: options.env } : {}),
  });
  return promise.then((code) => ({ code, stdout, stderr }));
}

interface StructuralDiff {
  missingFiles: string[];
  extraFiles: string[];
  fileDiffs: { path: string; reason: string }[];
}

function structuralDiff(
  original: readonly { path: string; content: string }[],
  exported: readonly { path: string; content: string }[],
  defaultType = DEFAULT_CONCEPT_TYPE,
): StructuralDiff {
  const isConcept = (p: string) => p !== "index.md" && p !== "log.md";
  const origMap = new Map(
    original.filter((f) => isConcept(f.path)).map((f) => [f.path, f.content]),
  );
  const expMap = new Map(exported.filter((f) => isConcept(f.path)).map((f) => [f.path, f.content]));

  const missingFiles = [...origMap.keys()].filter((p) => !expMap.has(p)).sort();
  const extraFiles = [...expMap.keys()].filter((p) => !origMap.has(p)).sort();
  const fileDiffs: { path: string; reason: string }[] = [];

  for (const [path, origText] of origMap) {
    const expText = expMap.get(path);
    if (expText === undefined) continue;
    const orig = parseConceptFile(origText).document;
    const exp = parseConceptFile(expText).document;

    const expectedType = orig.type ?? defaultType;
    if (exp.type !== expectedType) {
      fileDiffs.push({ path, reason: `type: ${exp.type} !== ${expectedType}` });
    }
    for (const key of ["title", "description", "resource", "timestamp"] as const) {
      if (exp[key] !== orig[key]) {
        fileDiffs.push({ path, reason: `${key}: ${String(exp[key])} !== ${String(orig[key])}` });
      }
    }
    if (JSON.stringify(exp.tags) !== JSON.stringify(orig.tags)) {
      fileDiffs.push({ path, reason: "tags differ" });
    }
    if (
      JSON.stringify(exp.extra) !== JSON.stringify(orig.extra) ||
      JSON.stringify(Object.keys(exp.extra)) !== JSON.stringify(Object.keys(orig.extra))
    ) {
      fileDiffs.push({ path, reason: "extra frontmatter keys or values differ" });
    }
    if (exp.body !== orig.body) {
      fileDiffs.push({ path, reason: "body differs" });
    }
    if (
      orig.project !== undefined &&
      JSON.stringify(exp.project) !== JSON.stringify(orig.project)
    ) {
      fileDiffs.push({ path, reason: "project namespace differs" });
    }
    if (orig.task !== undefined && JSON.stringify(exp.task) !== JSON.stringify(orig.task)) {
      fileDiffs.push({ path, reason: "task namespace differs" });
    }
  }

  return { missingFiles, extraFiles, fileDiffs };
}

const TEMPLATES = [
  "business",
  "dev",
  "maintainer",
  "personal",
  "product-research",
  "research",
  "saas-engineering",
  "sales",
  "solo-founder",
  "support",
] as const;

describe("loredesk init & templates", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function makeTempDir(prefix = "loredesk-init-"): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    return dir;
  }

  it("discovers all starter templates and documents init/--template/--list-templates in help", () => {
    expect(listAvailableTemplates()).toEqual([...TEMPLATES]);
    const help = formatHelp();
    expect(help).toContain("loredesk init [--template <name> | --list-templates]");
    expect(help).toContain("--template <name>");
    expect(help).toContain("--list-templates");
    for (const name of TEMPLATES) {
      expect(help).toContain(name);
    }
  });

  it("lists all available templates with `init --list-templates` (human and --json) without creating a DB", async () => {
    const dir = await makeTempDir("loredesk-list-templates-");
    const dbPath = join(dir, "should-not-exist.db");

    const human = await captureCli(["init", "--list-templates", "--db", dbPath], { env: {} });
    expect(human.code).toBe(0);
    expect(human.stderr).toBe("");
    expect(existsSync(dbPath)).toBe(false);
    for (const name of TEMPLATES) {
      expect(human.stdout).toContain(name);
    }
    expect(human.stdout).toContain("SaaS Engineering Desk");
    expect(human.stdout).toContain("Solo Founder Desk");
    expect(human.stdout).toContain("Product & Research Desk");
    expect(human.stdout).toContain("--agent-writes draft");

    const jsonRes = await captureCli(["init", "--list-templates", "--json", "--db", dbPath], {
      env: {},
    });
    expect(jsonRes.code).toBe(0);
    expect(jsonRes.stderr).toBe("");
    expect(existsSync(dbPath)).toBe(false);

    const parsed = JSON.parse(jsonRes.stdout) as {
      templates: {
        name: string;
        title: string;
        description: string;
        project_kinds: string[];
        suggested_actors: { id: string; name: string }[];
        recommended_flags: Record<string, unknown>;
      }[];
    };
    expect(parsed.templates.map((t) => t.name)).toEqual([...TEMPLATES]);
    const saas = parsed.templates.find((t) => t.name === "saas-engineering");
    expect(saas).toMatchObject({
      name: "saas-engineering",
      title: "SaaS Engineering Desk",
      project_kinds: ["epic", "story", "task"],
      recommended_flags: { agent_writes: "draft" },
    });
    expect(saas?.suggested_actors.map((a) => a.id)).toEqual([
      "human:cto",
      "agent:architect",
      "agent:coder",
      "agent:reviewer",
    ]);

    const conflict = await captureCli(
      ["init", "--list-templates", "--template", "saas-engineering", "--db", dbPath],
      { env: {} },
    );
    expect(conflict.code).toBe(1);
    expect(conflict.stderr).toContain("Cannot combine --list-templates with --template");
    expect(existsSync(dbPath)).toBe(false);
  });

  it("verifies saas-engineering orient(), section descriptions, DAG, and CTO approval unblocking", async () => {
    const dir = await makeTempDir("loredesk-saas-eng-");
    const dbPath = join(dir, "saas.db");
    const res = await captureCli(["init", "--template", "saas-engineering", "--db", dbPath], {
      env: {},
    });
    expect(res.code).toBe(0);

    const desk = await openDesk({ path: dbPath });
    try {
      const orient = await desk.inbox.orient("human:cto");
      const sectionsByPath = new Map(orient.sections.map((s) => [s.path, s]));
      for (const expected of ["architecture", "conventions", "decisions", "projects", "tasks"]) {
        const sec = sectionsByPath.get(expected);
        expect(sec, `Missing orient section '${expected}'`).toBeDefined();
        expect(sec?.description?.trim().length).toBeGreaterThan(0);
      }
      expect(orient.key_concepts?.length ?? 0).toBeGreaterThan(0);
      expect(orient.my_open_tasks.map((t) => t.id)).toContain("tasks/t-se0006");

      const read = await desk.changes.read({
        ids: [
          "projects/billing-v2",
          "tasks/t-se0001",
          "tasks/t-se0002",
          "tasks/t-se0003",
          "tasks/t-se0004",
          "tasks/t-se0005",
          "tasks/t-se0006",
        ],
      });
      expect(read.missing).toEqual([]);
      const byId = new Map(read.concepts.map((c) => [c.id, c]));
      expect(byId.get("projects/billing-v2")?.project?.kinds).toEqual(["epic", "story", "task"]);
      expect(byId.get("tasks/t-se0003")?.task?.ready).toBe(true);
      expect(byId.get("tasks/t-se0004")?.task?.ready).toBe(false);
      expect(byId.get("tasks/t-se0004")?.task?.depends_on).toEqual(["tasks/t-se0003"]);
      expect(byId.get("tasks/t-se0005")?.task?.state).toBe("blocked");
      expect(byId.get("tasks/t-se0006")?.task?.blocks).toBe("tasks/t-se0005");

      await desk.tasks.taskClaim("human:cto", { id: "tasks/t-se0006" });
      const approved = await desk.tasks.taskUpdate("human:cto", {
        id: "tasks/t-se0006",
        state: "done",
        result: "Approved schema and progressive rollout rings.",
      });
      expect(approved.unblocked_parent).toBe("tasks/t-se0005");
    } finally {
      await desk.close();
    }
  });

  it("verifies solo-founder and product-research orient(), sections, and task hierarchies", async () => {
    const dir = await makeTempDir("loredesk-curated-extra-");

    const soloDb = join(dir, "solo.db");
    const soloRes = await captureCli(["init", "--template", "solo-founder", "--db", soloDb], {
      env: {},
    });
    expect(soloRes.code).toBe(0);
    const soloDesk = await openDesk({ path: soloDb });
    try {
      const orient = await soloDesk.inbox.orient("human:founder");
      expect(orient.sections.map((s) => s.path)).toEqual(
        expect.arrayContaining(["conventions", "customers", "decisions", "projects", "strategy"]),
      );
      expect(orient.sections.every((s) => (s.description?.trim().length ?? 0) > 0)).toBe(true);
      expect(orient.my_open_tasks.map((t) => t.id)).toContain("tasks/t-sf0005");
    } finally {
      await soloDesk.close();
    }

    const prDb = join(dir, "product-research.db");
    const prRes = await captureCli(["init", "--template", "product-research", "--db", prDb], {
      env: {},
    });
    expect(prRes.code).toBe(0);
    const prDesk = await openDesk({ path: prDb });
    try {
      const orient = await prDesk.inbox.orient("human:pm");
      expect(orient.sections.map((s) => s.path)).toEqual(
        expect.arrayContaining([
          "conventions",
          "decisions",
          "projects",
          "research",
          "specs",
          "tasks",
        ]),
      );
      expect(orient.sections.every((s) => (s.description?.trim().length ?? 0) > 0)).toBe(true);
      expect(orient.my_open_tasks.map((t) => t.id)).toContain("tasks/t-pr0005");
    } finally {
      await prDesk.close();
    }
  });

  for (const name of TEMPLATES) {
    describe(`template '${name}'`, () => {
      it("validates loredesk.template.json and ensures sample_tasks exist in the bundle", async () => {
        const loaded = await loadTemplate(name);
        expect(loaded.manifest.name).toBe(name);
        expect(loaded.manifest.project_kinds.length).toBeGreaterThan(0);
        expect(loaded.manifest.suggested_actors.length).toBeGreaterThan(0);
        expect(loaded.manifest.sample_tasks.length).toBeGreaterThan(0);

        const files = await walkMarkdownFiles(loaded.dir);
        const byId = new Map(
          files
            .filter((f) => f.path !== "index.md" && f.path !== "log.md")
            .map((f) => [f.path.slice(0, -3), parseConceptFile(f.content).document]),
        );

        for (const sample of loaded.manifest.sample_tasks) {
          const doc = byId.get(sample.id);
          expect(doc, `Missing sample task ${sample.id} in template '${name}'`).toBeDefined();
          expect(doc?.type).toBe("Task");
          expect(doc?.title).toBe(sample.title);
          expect(doc?.task).toBeDefined();
        }
      });

      it("imports cleanly with zero warnings and passes OKF round-trip with empty structural diff", async () => {
        const loaded = await loadTemplate(name);
        const originalFiles = await walkMarkdownFiles(loaded.dir);
        const dir = await makeTempDir(`loredesk-rt-${name}-`);
        const exportDir1 = join(dir, "export-1");
        const exportDir2 = join(dir, "export-2");

        const desk1 = await openDesk({ path: ":memory:" });
        try {
          const imp1 = await importBundle(desk1.changes, "human:owner", { dir: loaded.dir });
          expect(imp1.warnings).toEqual([]);
          expect(imp1.created).toBeGreaterThan(0);

          const exp1 = await exportBundle(desk1.storage, { dir: exportDir1 });
          expect(exp1.concepts).toBe(imp1.concepts.length);
        } finally {
          await desk1.close();
        }

        const exportedFiles1 = await walkMarkdownFiles(exportDir1);
        expect(structuralDiff(originalFiles, exportedFiles1)).toEqual({
          missingFiles: [],
          extraFiles: [],
          fileDiffs: [],
        });

        const desk2 = await openDesk({ path: ":memory:" });
        try {
          const imp2 = await importBundle(desk2.changes, "human:owner", { dir: exportDir1 });
          expect(imp2.warnings).toEqual([]);
          await exportBundle(desk2.storage, { dir: exportDir2 });
        } finally {
          await desk2.close();
        }

        const exportedFiles2 = await walkMarkdownFiles(exportDir2);
        expect(structuralDiff(exportedFiles1, exportedFiles2)).toEqual({
          missingFiles: [],
          extraFiles: [],
          fileDiffs: [],
        });
      });

      it("initializes a desk via runCli with expected concepts, projects, tasks, actors, and output", async () => {
        const dir = await makeTempDir(`loredesk-cli-init-${name}-`);
        const dbPath = join(dir, `${name}.db`);
        const loaded = await loadTemplate(name);

        const res = await captureCli(["init", "--template", name, "--db", dbPath], { env: {} });
        expect(res.code).toBe(0);
        expect(res.stderr).toBe("");
        expect(res.stdout).toContain(`Initialized Loredesk desk (${name})`);
        expect(res.stdout).toContain(dbPath);
        expect(res.stdout).toContain("loredesk connect ");
        expect(res.stdout).toContain("npx loredesk");
        if (loaded.manifest.recommended_flags.agent_writes === "draft") {
          expect(res.stdout).toContain("--agent-writes draft");
        }

        // Verify JSON mode on a second DB path
        const jsonDbPath = join(dir, `${name}-json.db`);
        const jsonRes = await captureCli(
          ["init", "--template", name, "--db", jsonDbPath, "--json"],
          { env: {} },
        );
        expect(jsonRes.code).toBe(0);
        const parsed = JSON.parse(jsonRes.stdout) as InitOutput;
        expect(parsed.template).toBe(name);
        expect(parsed.dbPath).toBe(jsonDbPath);
        expect(parsed.warnings).toEqual([]);
        expect(parsed.conceptsImported).toBeGreaterThanOrEqual(10);
        expect(parsed.actorsAdded).toEqual(loaded.manifest.suggested_actors);

        const desk = await openDesk({ path: dbPath });
        try {
          const actors = await desk.actors.listActors();
          for (const suggested of loaded.manifest.suggested_actors) {
            const found = actors.find((a) => a.id === suggested.id);
            expect(found).toBeDefined();
            expect(found?.name).toBe(suggested.name);
            expect(found?.has_token).toBe(false);
          }

          const projects = await desk.projects.listProjects();
          expect(projects.length).toBeGreaterThanOrEqual(1);
          expect(projects[0]?.kinds).toEqual(loaded.manifest.project_kinds);

          const tasks = await desk.tasks.listTasks({});
          expect(tasks.length).toBe(loaded.manifest.sample_tasks.length);
        } finally {
          await desk.close();
        }
      });
    });
  }

  it("verifies personal template sections, hierarchy, and v0.2 ACL/recurrence notes", async () => {
    const dir = await makeTempDir("loredesk-personal-");
    const dbPath = join(dir, "personal.db");
    const res = await captureCli(["init", "--template", "personal", "--db", dbPath], { env: {} });
    expect(res.code).toBe(0);

    const desk = await openDesk({ path: dbPath });
    try {
      const orient = await desk.inbox.orient("human:owner");
      const folders = orient.sections.map((s) => s.path);
      for (const expected of [
        "home",
        "family",
        "finance",
        "health",
        "contracts",
        "preferences",
        "projects",
        "tasks",
      ]) {
        expect(folders).toContain(expected);
      }

      const read = await desk.changes.read({
        ids: [
          "projects/life-admin",
          "tasks/t-p00001",
          "tasks/t-p00002",
          "preferences/agent-access",
        ],
      });
      const byId = new Map(read.concepts.map((c) => [c.id, c]));
      expect(byId.get("projects/life-admin")?.project?.kinds).toEqual(["area", "goal", "todo"]);
      expect(byId.get("tasks/t-p00001")?.task?.children?.total).toBe(1);
      expect(byId.get("tasks/t-p00002")?.task?.children?.total).toBe(3);
      expect(byId.get("preferences/agent-access")?.body).toContain("v0.2");
    } finally {
      await desk.close();
    }
  });

  it("verifies dev template ADRs, epic->story->task hierarchy, DAG ready queue, and refs", async () => {
    const dir = await makeTempDir("loredesk-dev-");
    const dbPath = join(dir, "dev.db");
    const res = await captureCli(["init", "--template", "dev", "--db", dbPath], { env: {} });
    expect(res.code).toBe(0);

    const desk = await openDesk({ path: dbPath });
    try {
      const read = await desk.changes.read({
        ids: [
          "projects/checkout-api",
          "projects/checkout-api/decisions/001-idempotency-keys",
          "conventions/github-webhook-recipe",
          "tasks/t-d00001",
          "tasks/t-d00002",
          "tasks/t-d00003",
          "tasks/t-d00004",
          "tasks/t-d00005",
          "tasks/t-d00006",
        ],
      });
      expect(read.missing).toEqual([]);
      const byId = new Map(read.concepts.map((c) => [c.id, c]));

      expect(byId.get("projects/checkout-api")?.project?.kinds).toEqual(["epic", "story", "task"]);
      expect(byId.get("tasks/t-d00001")?.task?.kind).toBe("epic");
      expect(byId.get("tasks/t-d00002")?.task?.kind).toBe("story");
      expect(byId.get("tasks/t-d00002")?.task?.parent).toBe("tasks/t-d00001");
      expect(byId.get("tasks/t-d00003")?.task?.ready).toBe(true);
      expect(byId.get("tasks/t-d00004")?.task?.ready).toBe(false);
      expect(byId.get("tasks/t-d00004")?.task?.depends_on).toEqual(["tasks/t-d00003"]);
      expect(byId.get("tasks/t-d00004")?.task?.refs).toEqual([
        { type: "branch", name: "feat/idempotency-middleware" },
        { type: "pr", url: "https://github.com/example/checkout-api/pull/42", name: "#42" },
      ]);
      expect(byId.get("tasks/t-d00005")?.task?.ready).toBe(false);
      expect(byId.get("tasks/t-d00006")?.task?.depends_on).toEqual([
        "tasks/t-d00004",
        "tasks/t-d00005",
      ]);
    } finally {
      await desk.close();
    }
  });

  it("verifies business template sections and live ask-a-human approval unblocking flow", async () => {
    const dir = await makeTempDir("loredesk-business-");
    const dbPath = join(dir, "business.db");
    const res = await captureCli(["init", "--template", "business", "--db", dbPath], { env: {} });
    expect(res.code).toBe(0);

    const desk = await openDesk({ path: dbPath });
    try {
      const orient = await desk.inbox.orient("human:owner");
      const folders = orient.sections.map((s) => s.path);
      for (const expected of [
        "company",
        "offer",
        "clients",
        "processes",
        "decisions",
        "projects",
        "tasks",
      ]) {
        expect(folders).toContain(expected);
      }

      // human:owner sees the approval task in their open tasks and completing it unblocks agent:sales
      expect(orient.my_open_tasks.map((t) => t.id)).toContain("tasks/t-b00003");
      const claimed = await desk.tasks.taskClaim("human:owner", { id: "tasks/t-b00003" });
      expect(claimed.task.task?.blocks).toBe("tasks/t-b00002");

      const updated = await desk.tasks.taskUpdate("human:owner", {
        id: "tasks/t-b00003",
        state: "done",
        result: "Approved — proceed with 12% discount.",
      });
      expect(updated.state).toBe("done");
      expect(updated.unblocked_parent).toBe("tasks/t-b00002");
    } finally {
      await desk.close();
    }
  });

  it("verifies support template sections, ask-a-human refund escalation, and dependency queue", async () => {
    const dir = await makeTempDir("loredesk-support-");
    const dbPath = join(dir, "support.db");
    const res = await captureCli(["init", "--template", "support", "--db", dbPath], { env: {} });
    expect(res.code).toBe(0);

    const desk = await openDesk({ path: dbPath });
    try {
      const orient = await desk.inbox.orient("human:lead");
      const folders = orient.sections.map((s) => s.path);
      for (const expected of [
        "customers",
        "playbooks",
        "policies",
        "product",
        "projects",
        "replies",
        "tasks",
      ]) {
        expect(folders).toContain(expected);
      }

      const read = await desk.changes.read({
        ids: [
          "projects/support-queue",
          "tasks/t-s00001",
          "tasks/t-s00002",
          "tasks/t-s00003",
          "tasks/t-s00004",
          "tasks/t-s00005",
        ],
      });
      expect(read.missing).toEqual([]);
      const byId = new Map(read.concepts.map((c) => [c.id, c]));

      expect(byId.get("projects/support-queue")?.project?.kinds).toEqual(["queue", "ticket"]);
      expect(byId.get("tasks/t-s00001")?.task?.children?.total).toBe(4);
      expect(byId.get("tasks/t-s00004")?.task?.ready).toBe(true);
      expect(byId.get("tasks/t-s00005")?.task?.ready).toBe(false);
      expect(byId.get("tasks/t-s00005")?.task?.depends_on).toEqual(["tasks/t-s00004"]);

      // Completing human:lead's goodwill refund decision unblocks agent:support
      expect(orient.my_open_tasks.map((t) => t.id)).toContain("tasks/t-s00003");
      const claimed = await desk.tasks.taskClaim("human:lead", { id: "tasks/t-s00003" });
      expect(claimed.task.task?.blocks).toBe("tasks/t-s00002");

      const updated = await desk.tasks.taskUpdate("human:lead", {
        id: "tasks/t-s00003",
        state: "done",
        result: "Approved — issue goodwill refund for Northstar Bakery.",
      });
      expect(updated.state).toBe("done");
      expect(updated.unblocked_parent).toBe("tasks/t-s00002");
    } finally {
      await desk.close();
    }
  });

  it("verifies sales template sections, pipeline->deal->step hierarchy, and depends_on chain", async () => {
    const dir = await makeTempDir("loredesk-sales-");
    const dbPath = join(dir, "sales.db");
    const res = await captureCli(["init", "--template", "sales", "--db", dbPath], { env: {} });
    expect(res.code).toBe(0);

    const desk = await openDesk({ path: dbPath });
    try {
      const orient = await desk.inbox.orient("human:owner");
      const folders = orient.sections.map((s) => s.path);
      for (const expected of ["accounts", "icp", "pipeline", "playbooks", "projects", "tasks"]) {
        expect(folders).toContain(expected);
      }

      const read = await desk.changes.read({
        ids: [
          "projects/q2-outbound-pipeline",
          "tasks/t-a00001",
          "tasks/t-a00002",
          "tasks/t-a00003",
          "tasks/t-a00004",
          "tasks/t-a00005",
        ],
      });
      expect(read.missing).toEqual([]);
      const byId = new Map(read.concepts.map((c) => [c.id, c]));

      expect(byId.get("projects/q2-outbound-pipeline")?.project?.kinds).toEqual([
        "pipeline",
        "deal",
        "step",
      ]);
      expect(byId.get("tasks/t-a00001")?.task?.kind).toBe("pipeline");
      expect(byId.get("tasks/t-a00002")?.task?.kind).toBe("deal");
      expect(byId.get("tasks/t-a00002")?.task?.parent).toBe("tasks/t-a00001");
      expect(byId.get("tasks/t-a00002")?.task?.children?.total).toBe(3);
      expect(byId.get("tasks/t-a00003")?.task?.ready).toBe(true);
      expect(byId.get("tasks/t-a00004")?.task?.ready).toBe(false);
      expect(byId.get("tasks/t-a00004")?.task?.depends_on).toEqual(["tasks/t-a00003"]);
      expect(byId.get("tasks/t-a00005")?.task?.ready).toBe(false);
      expect(byId.get("tasks/t-a00005")?.task?.depends_on).toEqual(["tasks/t-a00004"]);
    } finally {
      await desk.close();
    }
  });

  it("verifies research template sections, sources, project->question->task hierarchy, and depends_on chain", async () => {
    const dir = await makeTempDir("loredesk-research-");
    const dbPath = join(dir, "research.db");
    const res = await captureCli(["init", "--template", "research", "--db", dbPath], { env: {} });
    expect(res.code).toBe(0);

    const desk = await openDesk({ path: dbPath });
    try {
      const orient = await desk.inbox.orient("human:researcher");
      const folders = orient.sections.map((s) => s.path);
      for (const expected of [
        "findings",
        "method",
        "notes",
        "projects",
        "questions",
        "sources",
        "tasks",
      ]) {
        expect(folders).toContain(expected);
      }

      const read = await desk.changes.read({
        ids: [
          "projects/urban-cooling-review",
          "sources/chen-2023-canopy-cooling",
          "tasks/t-r00001",
          "tasks/t-r00002",
          "tasks/t-r00003",
          "tasks/t-r00004",
          "tasks/t-r00005",
        ],
      });
      expect(read.missing).toEqual([]);
      const byId = new Map(read.concepts.map((c) => [c.id, c]));

      expect(byId.get("projects/urban-cooling-review")?.project?.kinds).toEqual([
        "project",
        "question",
        "task",
      ]);
      expect(byId.get("sources/chen-2023-canopy-cooling")?.resource).toBe(
        "https://doi.org/10.5555/example-urban-climate-2023-014",
      );
      expect(byId.get("tasks/t-r00001")?.task?.kind).toBe("project");
      expect(byId.get("tasks/t-r00002")?.task?.kind).toBe("question");
      expect(byId.get("tasks/t-r00002")?.task?.parent).toBe("tasks/t-r00001");
      expect(byId.get("tasks/t-r00003")?.task?.ready).toBe(true);
      expect(byId.get("tasks/t-r00004")?.task?.ready).toBe(false);
      expect(byId.get("tasks/t-r00004")?.task?.depends_on).toEqual(["tasks/t-r00003"]);
      expect(byId.get("tasks/t-r00005")?.task?.ready).toBe(false);
      expect(byId.get("tasks/t-r00005")?.task?.depends_on).toEqual(["tasks/t-r00004"]);
    } finally {
      await desk.close();
    }
  });

  it("verifies maintainer template sections, milestone->issue->task hierarchy, GitHub refs, and depends_on chain", async () => {
    const dir = await makeTempDir("loredesk-maintainer-");
    const dbPath = join(dir, "maintainer.db");
    const res = await captureCli(["init", "--template", "maintainer", "--db", dbPath], {
      env: {},
    });
    expect(res.code).toBe(0);

    const desk = await openDesk({ path: dbPath });
    try {
      const orient = await desk.inbox.orient("human:maintainer");
      const folders = orient.sections.map((s) => s.path);
      for (const expected of [
        "contributing",
        "governance",
        "projects",
        "releases",
        "tasks",
        "triage",
      ]) {
        expect(folders).toContain(expected);
      }

      const read = await desk.changes.read({
        ids: [
          "projects/kestrel-v1-4",
          "tasks/t-m00001",
          "tasks/t-m00002",
          "tasks/t-m00003",
          "tasks/t-m00004",
          "tasks/t-m00005",
          "tasks/t-m00006",
        ],
      });
      expect(read.missing).toEqual([]);
      const byId = new Map(read.concepts.map((c) => [c.id, c]));

      expect(byId.get("projects/kestrel-v1-4")?.project?.kinds).toEqual([
        "milestone",
        "issue",
        "task",
      ]);
      expect(byId.get("tasks/t-m00001")?.task?.kind).toBe("milestone");
      expect(byId.get("tasks/t-m00002")?.task?.kind).toBe("issue");
      expect(byId.get("tasks/t-m00002")?.task?.parent).toBe("tasks/t-m00001");
      expect(byId.get("tasks/t-m00003")?.task?.parent).toBe("tasks/t-m00002");
      expect(byId.get("tasks/t-m00003")?.task?.ready).toBe(true);
      expect(byId.get("tasks/t-m00004")?.task?.ready).toBe(false);
      expect(byId.get("tasks/t-m00004")?.task?.depends_on).toEqual(["tasks/t-m00003"]);
      expect(byId.get("tasks/t-m00004")?.task?.refs).toEqual([
        { type: "pr", url: "https://github.com/example/kestrel-cli/pull/121", name: "#121" },
      ]);
      expect(byId.get("tasks/t-m00006")?.task?.ready).toBe(false);
      expect(byId.get("tasks/t-m00006")?.task?.depends_on).toEqual(["tasks/t-m00004"]);
    } finally {
      await desk.close();
    }
  });

  it("creates an empty desk when init is run without --template", async () => {
    const dir = await makeTempDir("loredesk-empty-");
    const dbPath = join(dir, "empty.db");

    const res = await captureCli(["init", "--db", dbPath], { env: {} });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toContain(`Initialized empty Loredesk desk at ${dbPath}`);
    expect(existsSync(dbPath)).toBe(true);

    const desk = await openDesk({ path: dbPath });
    try {
      const list = await desk.changes.listConcepts({});
      expect(list).toEqual([]);
    } finally {
      await desk.close();
    }
  });

  it("refuses to overwrite an existing DB file and leaves it untouched", async () => {
    const dir = await makeTempDir("loredesk-existing-");
    const dbPath = join(dir, "existing.db");
    const sentinel = "existing-db-sentinel-bytes";
    await writeFile(dbPath, sentinel, "utf8");

    const withTemplate = await captureCli(["init", "--template", "dev", "--db", dbPath], {
      env: {},
    });
    expect(withTemplate.code).toBe(1);
    expect(withTemplate.stderr).toContain("already exists");
    expect(withTemplate.stderr).toContain("--db");
    expect(await readFile(dbPath, "utf8")).toBe(sentinel);

    const withoutTemplate = await captureCli(["init", "--db", dbPath], { env: {} });
    expect(withoutTemplate.code).toBe(1);
    expect(withoutTemplate.stderr).toContain("already exists");
    expect(await readFile(dbPath, "utf8")).toBe(sentinel);
  });

  it("fails clearly on an unknown template without creating the DB file", async () => {
    const dir = await makeTempDir("loredesk-unknown-");
    const dbPath = join(dir, "should-not-exist.db");

    const res = await captureCli(["init", "--template", "foo", "--db", dbPath], { env: {} });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(
      "Unknown template 'foo' (available: business, dev, maintainer, personal, product-research, research, saas-engineering, sales, solo-founder, support)",
    );
    expect(existsSync(dbPath)).toBe(false);
  });

  it("rejects :memory: as a target for init", async () => {
    const res = await captureCli(["init", "--template", "dev", "--db", ":memory:"], { env: {} });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(":memory:");
  });

  it("creates missing parent directories on init but fails with a friendly one-line error when a parent ancestor is a file", async () => {
    const dir = await makeTempDir("loredesk-init-parent-");
    const nestedDb = join(dir, "new-dir", "sub", "lore.db");

    const ok = await captureCli(["init", "--db", nestedDb], { env: {} });
    expect(ok.code).toBe(0);
    expect(ok.stderr).toBe("");
    expect(existsSync(nestedDb)).toBe(true);

    const blockingFile = join(dir, "not-a-dir");
    await writeFile(blockingFile, "occupied", "utf8");
    const blockedDb = join(blockingFile, "nested", "lore.db");

    const blocked = await captureCli(["init", "--db", blockedDb], { env: {} });
    expect(blocked.code).toBe(1);
    expect(blocked.stdout).toBe("");
    expect(blocked.stderr.trim().split("\n")).toHaveLength(1);
    expect(blocked.stderr).toContain(blockedDb);
    expect(blocked.stderr).toContain(`'${blockingFile}' exists and is not a directory`);
    expect(blocked.stderr).not.toContain("ENOTDIR");
    expect(blocked.stderr).not.toContain("EEXIST");
  });
});
