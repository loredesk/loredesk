import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@loredesk/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  type PackedCli,
  packLoredeskCli,
  runNpx,
  runNpxResult,
  startPackedServer,
} from "./helpers.js";

interface InitJsonOutput {
  dbPath: string;
  template: string | null;
  conceptsImported: number;
  actorsAdded: { id: string; name: string }[];
  warnings: unknown[];
}

describe("loredesk packed CLI templates e2e", () => {
  let packed: PackedCli | undefined;
  const cleanups: (() => Promise<void>)[] = [];

  beforeAll(async () => {
    packed = await packLoredeskCli("loredesk-templates-e2e-pack-");
  }, 180_000);

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  afterAll(async () => {
    await packed?.cleanup();
  });

  it("initializes and serves the personal template with expected concepts, projects, tasks, and Web UI", async () => {
    if (!packed) throw new Error("Expected packed CLI in beforeAll");

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-tpl-personal-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "personal.db");

    const initOut = runNpx(
      packed.tarball,
      ["init", "--template", "personal", "--db", dbPath, "--json"],
      { cwd: workDir, env: packed.npxEnv },
    );
    const initJson = JSON.parse(initOut) as InitJsonOutput;
    expect(initJson.template).toBe("personal");
    expect(initJson.conceptsImported).toBeGreaterThanOrEqual(10);
    expect(initJson.warnings).toEqual([]);
    expect(initJson.actorsAdded.map((a) => a.id)).toEqual(
      expect.arrayContaining(["human:owner", "agent:assistant", "agent:shopping"]),
    );

    const server = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    cleanups.push(() => server.stop());

    // Assert static Web UI HTML is served
    const uiRes = await fetch(`${server.url}/`);
    expect(uiRes.status).toBe(200);
    expect(uiRes.headers.get("content-type")).toContain("text/html");
    const html = await uiRes.text();
    expect(html).toContain('<div id="app">');

    // Assert personal template projects, concepts, and sample tasks via REST
    const client = createClient({ baseUrl: server.url, actor: "human:owner" });

    const { projects } = await client.listProjects();
    const lifeAdmin = projects.find((p) => p.id === "projects/life-admin");
    expect(lifeAdmin).toBeDefined();
    expect(lifeAdmin?.title).toBe("Life Admin");
    expect(lifeAdmin?.kinds).toEqual(["area", "goal", "todo"]);

    const budgetRules = await client.readConcept("finance/budget-rules");
    expect(budgetRules.type).toBe("Policy");
    expect(budgetRules.title).toBe("Personal Budget Rules");

    const utilities = await client.readConcept("home/utilities");
    expect(utilities.title).toBe("Home Utilities");

    const accessPolicy = await client.readConcept("preferences/agent-access");
    expect(accessPolicy.title).toBe("Agent Access Boundaries");

    const { tasks } = await client.listTasks({ project: "projects/life-admin" });
    expect(tasks.map((t) => t.id)).toEqual(
      expect.arrayContaining(["tasks/t-p00001", "tasks/t-p00003", "tasks/t-p00005"]),
    );
  });

  it("initializes and serves the business template with expected concepts, projects, tasks, and Web UI", async () => {
    if (!packed) throw new Error("Expected packed CLI in beforeAll");

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-tpl-business-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "business.db");

    const initOut = runNpx(
      packed.tarball,
      ["init", "--template", "business", "--db", dbPath, "--json"],
      { cwd: workDir, env: packed.npxEnv },
    );
    const initJson = JSON.parse(initOut) as InitJsonOutput;
    expect(initJson.template).toBe("business");
    expect(initJson.conceptsImported).toBeGreaterThanOrEqual(10);
    expect(initJson.warnings).toEqual([]);
    expect(initJson.actorsAdded.map((a) => a.id)).toEqual(
      expect.arrayContaining(["human:owner", "agent:sales", "agent:ops"]),
    );

    const server = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    cleanups.push(() => server.stop());

    // Assert static Web UI HTML is served
    const uiRes = await fetch(`${server.url}/`);
    expect(uiRes.status).toBe(200);
    expect(uiRes.headers.get("content-type")).toContain("text/html");
    const html = await uiRes.text();
    expect(html).toContain('<div id="app">');

    // Assert business template projects, concepts, and approval-flow tasks via REST
    const client = createClient({ baseUrl: server.url, actor: "human:owner" });

    const { projects } = await client.listProjects();
    const acmeDeal = projects.find((p) => p.id === "projects/acme-q1-deal");
    expect(acmeDeal).toBeDefined();
    expect(acmeDeal?.title).toBe("ACME Q1 Deal");
    expect(acmeDeal?.kinds).toEqual(["project", "task"]);

    const pricingPolicy = await client.readConcept("company/pricing-policy");
    expect(pricingPolicy.type).toBe("Policy");
    expect(pricingPolicy.title).toBe("Pricing and Discount Policy");

    const overview = await client.readConcept("company/overview");
    expect(overview.title).toBe("Company Overview");

    const acme = await client.readConcept("clients/acme");
    expect(acme.title).toBe("ACME Corp");

    const { tasks } = await client.listTasks({ project: "projects/acme-q1-deal" });
    const salesTask = tasks.find((t) => t.id === "tasks/t-b00002");
    const ownerApproval = tasks.find((t) => t.id === "tasks/t-b00003");
    expect(salesTask?.state).toBe("blocked");
    expect(salesTask?.assignee).toBe("agent:sales");
    expect(ownerApproval?.state).toBe("open");
    expect(ownerApproval?.assignee).toBe("human:owner");
    expect(ownerApproval?.blocks).toBe("tasks/t-b00002");
  });

  it.each([
    {
      name: "support",
      actor: "human:lead",
      expectedActors: ["human:lead", "agent:triage", "agent:support"],
      projectId: "projects/support-queue",
      projectTitle: "Q1 Support Queue",
      projectKinds: ["queue", "ticket"],
      conceptId: "policies/refund-policy",
      conceptTitle: "Refund and Credit Policy",
      taskIds: ["tasks/t-s00001", "tasks/t-s00002", "tasks/t-s00003", "tasks/t-s00005"],
    },
    {
      name: "sales",
      actor: "human:owner",
      expectedActors: ["human:owner", "agent:sdr", "agent:closer"],
      projectId: "projects/q2-outbound-pipeline",
      projectTitle: "Q2 Sales Pipeline",
      projectKinds: ["pipeline", "deal", "step"],
      conceptId: "icp/ideal-customer-profile",
      conceptTitle: "Ideal Customer Profile (ICP)",
      taskIds: ["tasks/t-a00001", "tasks/t-a00002", "tasks/t-a00003", "tasks/t-a00005"],
    },
    {
      name: "research",
      actor: "human:researcher",
      expectedActors: ["human:researcher", "agent:scout", "agent:analyst"],
      projectId: "projects/urban-cooling-review",
      projectTitle: "Urban Cooling Corridors Review",
      projectKinds: ["project", "question", "task"],
      conceptId: "questions/hypotheses",
      conceptTitle: "Primary Research Questions and Hypotheses",
      taskIds: ["tasks/t-r00001", "tasks/t-r00002", "tasks/t-r00003", "tasks/t-r00005"],
    },
    {
      name: "maintainer",
      actor: "human:maintainer",
      expectedActors: ["human:maintainer", "agent:triage", "agent:reviewer"],
      projectId: "projects/kestrel-v1-4",
      projectTitle: "Kestrel CLI v1.4 Release",
      projectKinds: ["milestone", "issue", "task"],
      conceptId: "releases/release-runbook",
      conceptTitle: "Release Process Runbook",
      taskIds: ["tasks/t-m00001", "tasks/t-m00002", "tasks/t-m00004", "tasks/t-m00006"],
    },
    {
      name: "saas-engineering",
      actor: "human:cto",
      expectedActors: ["human:cto", "agent:architect", "agent:coder", "agent:reviewer"],
      projectId: "projects/billing-v2",
      projectTitle: "Billing & Usage Metering v2",
      projectKinds: ["epic", "story", "task"],
      conceptId: "conventions/agent-rules",
      conceptTitle: "Agent Operating Rules",
      taskIds: ["tasks/t-se0001", "tasks/t-se0003", "tasks/t-se0005", "tasks/t-se0006"],
    },
    {
      name: "solo-founder",
      actor: "human:founder",
      expectedActors: ["human:founder", "agent:builder", "agent:growth", "agent:ops"],
      projectId: "projects/public-beta-launch",
      projectTitle: "Public Beta Launch",
      projectKinds: ["bet", "milestone", "task"],
      conceptId: "strategy/positioning-and-icp",
      conceptTitle: "Positioning and Ideal Customer Profile",
      taskIds: ["tasks/t-sf0001", "tasks/t-sf0003", "tasks/t-sf0004", "tasks/t-sf0005"],
    },
    {
      name: "product-research",
      actor: "human:pm",
      expectedActors: ["human:pm", "agent:researcher", "agent:synthesizer"],
      projectId: "projects/q2-activation-discovery",
      projectTitle: "Q2 Activation Discovery",
      projectKinds: ["initiative", "question", "task"],
      conceptId: "specs/onboarding-checklist-prd",
      conceptTitle: "Onboarding Checklist PRD",
      taskIds: ["tasks/t-pr0001", "tasks/t-pr0002", "tasks/t-pr0004", "tasks/t-pr0005"],
    },
  ])(
    "initializes and serves the $name template from the packed tarball",
    async ({
      name,
      actor,
      expectedActors,
      projectId,
      projectTitle,
      projectKinds,
      conceptId,
      conceptTitle,
      taskIds,
    }) => {
      if (!packed) throw new Error("Expected packed CLI in beforeAll");

      const workDir = await mkdtemp(join(tmpdir(), `loredesk-tpl-${name}-`));
      cleanups.push(() => rm(workDir, { recursive: true, force: true }));
      const dbPath = join(workDir, `${name}.db`);

      const initOut = runNpx(
        packed.tarball,
        ["init", "--template", name, "--db", dbPath, "--json"],
        { cwd: workDir, env: packed.npxEnv },
      );
      const initJson = JSON.parse(initOut) as InitJsonOutput;
      expect(initJson.template).toBe(name);
      expect(initJson.conceptsImported).toBeGreaterThanOrEqual(12);
      expect(initJson.warnings).toEqual([]);
      expect(initJson.actorsAdded.map((a) => a.id)).toEqual(expect.arrayContaining(expectedActors));

      const server = await startPackedServer(packed.tarball, dbPath, {
        cwd: workDir,
        env: packed.npxEnv,
      });
      cleanups.push(() => server.stop());

      const client = createClient({ baseUrl: server.url, actor });

      const { projects } = await client.listProjects();
      const project = projects.find((p) => p.id === projectId);
      expect(project).toBeDefined();
      expect(project?.title).toBe(projectTitle);
      expect(project?.kinds).toEqual(projectKinds);

      const concept = await client.readConcept(conceptId);
      expect(concept.title).toBe(conceptTitle);

      const { tasks } = await client.listTasks({ project: projectId });
      expect(tasks.map((t) => t.id)).toEqual(expect.arrayContaining(taskIds));
    },
  );

  it("lists bundled templates via `init --list-templates` and clones exported bundles with --force protection", async () => {
    if (!packed) throw new Error("Expected packed CLI in beforeAll");

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-tpl-list-clone-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const listJsonRaw = runNpx(packed.tarball, ["init", "--list-templates", "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    const listJson = JSON.parse(listJsonRaw) as { templates: { name: string; title: string }[] };
    expect(listJson.templates.map((t) => t.name)).toEqual([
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
    ]);

    // Initialize saas-engineering, export it, and clone into a fresh desk via the packed CLI
    const srcDb = join(workDir, "src-saas.db");
    runNpx(packed.tarball, ["init", "--template", "saas-engineering", "--db", srcDb, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });

    const exportedDir = join(workDir, "exported-saas");
    runNpx(packed.tarball, ["export", exportedDir, "--db", srcDb], {
      cwd: workDir,
      env: packed.npxEnv,
    });

    const clonedDb = join(workDir, "cloned-saas.db");
    const cloneOut = runNpx(packed.tarball, ["clone", exportedDir, "--db", clonedDb, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    const cloneJson = JSON.parse(cloneOut) as { created: number; concepts: string[] };
    expect(cloneJson.created).toBeGreaterThanOrEqual(12);
    expect(cloneJson.concepts).toContain("conventions/agent-rules");

    // Re-cloning without --force must exit non-zero
    const refused = runNpxResult(packed.tarball, ["clone", exportedDir, "--db", clonedDb], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("--force");
  });

  it("exits non-zero without creating a database when given an unknown template", async () => {
    if (!packed) throw new Error("Expected packed CLI in beforeAll");

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-tpl-unknown-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "should-not-exist.db");

    const res = runNpxResult(
      packed.tarball,
      ["init", "--template", "does-not-exist", "--db", dbPath],
      { cwd: workDir, env: packed.npxEnv },
    );

    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain(
      "Unknown template 'does-not-exist' (available: business, dev, maintainer, personal, product-research, research, saas-engineering, sales, solo-founder, support)",
    );
    expect(existsSync(dbPath)).toBe(false);
  });
});
