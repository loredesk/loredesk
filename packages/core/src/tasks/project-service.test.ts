import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestDesk, errorCode, type TestDesk } from "../testing.js";
import { ProjectService } from "./project-service.js";

let desk: TestDesk;
let projects: ProjectService;
beforeEach(async () => {
  desk = await createTestDesk();
  projects = new ProjectService({ changes: desk.changes });
});
afterEach(async () => {
  await desk.storage.close();
});

describe("ProjectService.projectCreate", () => {
  it("creates a Project concept and a projects row", async () => {
    const result = await projects.projectCreate("agent:sales", {
      slug: "acme-q1-deal",
      title: "ACME Q1 deal",
      goal: "Close the deal. See [pricing](../company/pricing.md).",
      owner: "human:patryk",
      tags: ["sales"],
      kinds: ["epic", "story", "task"],
    });
    expect(result).toEqual({ id: "projects/acme-q1-deal", version: 1 });

    const [concept] = (await desk.changes.read({ ids: [result.id] })).concepts;
    expect(concept).toMatchObject({
      id: "projects/acme-q1-deal",
      type: "Project",
      title: "ACME Q1 deal",
      body: "Close the deal. See [pricing](../company/pricing.md).",
      tags: ["sales"],
      status: "published",
      author: "agent:sales",
      links: ["company/pricing"],
      project: { state: "active", owner: "human:patryk", kinds: ["epic", "story", "task"] },
    });
    expect(await desk.storage.get("SELECT concept_id, state, owner, kinds FROM projects")).toEqual({
      concept_id: "projects/acme-q1-deal",
      state: "active",
      owner: "human:patryk",
      kinds: '["epic","story","task"]',
    });
    // The owner becomes an actor on first use.
    expect(await desk.storage.get("SELECT kind FROM actors WHERE id = 'human:patryk'")).toEqual({
      kind: "human",
    });
    const events = await desk.storage.all<{ kind: string }>("SELECT kind FROM events ORDER BY seq");
    expect(events.map((e) => e.kind)).toEqual(["concept.written", "project.created"]);
    expect(await desk.storage.get("SELECT kind, message FROM changes")).toEqual({
      kind: "task",
      message: "create project projects/acme-q1-deal",
    });
  });

  it("defaults kinds to task and versions project fields", async () => {
    await projects.projectCreate("human:patryk", { slug: "home", title: "Home", goal: "" });
    const [concept] = (await desk.changes.read({ ids: ["projects/home"], as_of: "c-1" })).concepts;
    expect(concept?.project).toEqual({ state: "active", kinds: ["task"] });
  });

  it("validates slug, kinds, owner and uniqueness", async () => {
    const create = (input: Partial<Parameters<ProjectService["projectCreate"]>[1]>) =>
      errorCode(() =>
        projects.projectCreate("agent:a", { slug: "p", title: "P", goal: "", ...input }),
      );
    expect(await create({ slug: "Bad Slug" })).toBe("INVALID_ID");
    expect(await create({ slug: "index" })).toBe("RESERVED_ID");
    expect(await create({ kinds: [] })).toBe("INVALID_KIND");
    expect(await create({ kinds: ["epic", "epic"] })).toBe("INVALID_KIND");
    expect(await create({ kinds: ["Epic"] })).toBe("INVALID_KIND");
    expect(await create({ owner: "patryk" })).toBe("INVALID_ID");
    expect(await create({})).toBeUndefined();
    expect(await create({})).toBe("VERSION_CONFLICT");
  });

  it("write keeps project fields when the body is edited", async () => {
    await projects.projectCreate("agent:a", {
      slug: "p",
      title: "P",
      goal: "v1",
      kinds: ["goal", "todo"],
    });
    await desk.changes.write("human:patryk", {
      id: "projects/p",
      type: "Project",
      body: "v2",
      expected_version: 1,
    });
    const [concept] = (await desk.changes.read({ ids: ["projects/p"] })).concepts;
    expect(concept).toMatchObject({ body: "v2", project: { kinds: ["goal", "todo"] } });
  });
});
