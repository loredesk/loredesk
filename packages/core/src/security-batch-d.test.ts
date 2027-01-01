import { afterEach, describe, expect, it } from "vitest";
import { ANONYMOUS_ACL_ACTOR } from "./acl/index.js";
import { createFakeClock } from "./clock.js";
import { createDesk, type Desk } from "./desk.js";
import { renderBundle } from "./okf/export.js";
import { importFiles } from "./okf/import.js";
import { openDatabase } from "./storage/open.js";
import type { Storage } from "./storage/types.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function newDesk(
  options: { agentWrites?: "published" | "draft" } = {},
): Promise<{ desk: Desk; storage: Storage }> {
  const clock = createFakeClock("2027-01-01T10:00:00.000Z");
  const storage = await openDatabase({ path: ":memory:", clock });
  const desk = createDesk({
    storage,
    clock,
    ...(options.agentWrites ? { agentWrites: options.agentWrites } : {}),
  });
  cleanups.push(() => desk.close());
  await desk.actors.addActor("human:owner", { name: "Owner" });
  await desk.actors.addActor("agent:worker", { name: "Worker" });
  return { desk, storage };
}

async function completeTask(
  desk: Desk,
  actor: string,
  id: string,
  result: string,
  options: Parameters<Desk["tasks"]["taskUpdate"]>[2] = {},
) {
  await desk.tasks.taskClaim(actor, { id }, options);
  return desk.tasks.taskUpdate(actor, { id, state: "done", result }, options);
}

describe("Security Batch D regression tests (#011, #012, #009, #020, #028, #040, #041)", () => {
  describe("#011 draft-only agent cannot delete published concepts or alter published metadata via revert", () => {
    it("blocks reverting creation of a published concept, reverting a published concept to draft, and reverting published metadata in draftOnly mode", async () => {
      const { desk } = await newDesk({ agentWrites: "draft" });

      // Create a published concept
      const createRes = await desk.changes.write("human:owner", {
        id: "guides/policy",
        type: "Note",
        title: "Policy",
        body: "See [[guides/other]]",
        status: "published",
        log: "create published policy",
      });
      await desk.changes.write("human:owner", {
        id: "guides/other",
        type: "Note",
        title: "Other",
        body: "Other note.",
        status: "published",
        log: "create other",
      });

      // 1. Draft-only agent tries to delete published concept by reverting its creation change (item.state === null)
      await expect(desk.changes.revert("agent:worker", createRes.change)).rejects.toThrow(
        /draft-only/i,
      );

      // Published concept must still exist
      const stillThere = await desk.changes.read({ ids: ["guides/policy"] });
      expect(stillThere.concepts).toHaveLength(1);
      expect(stillThere.concepts[0]?.status).toBe("published");

      // 2. Create draft v1 -> publish v2, then draft-only agent tries to revert published concept back to draft v1
      await desk.changes.write("agent:worker", {
        id: "guides/promoted",
        type: "Note",
        title: "Promoted",
        body: "Draft v1",
        status: "draft",
        log: "draft v1",
      });
      const publishRes = await desk.changes.write("human:owner", {
        id: "guides/promoted",
        type: "Note",
        title: "Promoted",
        body: "Published v2",
        status: "published",
        expected_version: 1,
        log: "publish v2",
      });

      await expect(desk.changes.revert("agent:worker", publishRes.change)).rejects.toThrow(
        /draft-only/i,
      );
      await expect(desk.changes.revert("agent:worker", "guides/promoted@1")).rejects.toThrow(
        /draft-only/i,
      );

      const promotedAfter = await desk.changes.read({ ids: ["guides/promoted"] });
      expect(promotedAfter.concepts[0]?.status).toBe("published");

      // 3. Draft-only agent tries to revert change_meta (salience, link meta, section description)
      await desk.changes.transact("human:owner", "sleep", "set salience", async (scope) => {
        await scope.setSalience("guides/policy", 0.9);
      });
      const salChanges = await desk.changes.listChanges({ limit: 1 });
      const salChange = salChanges[0]?.id;
      if (!salChange) throw new Error("expected salience change id");
      await expect(desk.changes.revert("agent:worker", salChange)).rejects.toThrow(/draft-only/i);

      await desk.changes.transact("human:owner", "sleep", "set link meta", async (scope) => {
        await scope.setLinkMetadata("guides/policy", "guides/other", 0.8, "supports");
      });
      const linkChanges = await desk.changes.listChanges({ limit: 1 });
      const linkChange = linkChanges[0]?.id;
      if (!linkChange) throw new Error("expected link meta change id");
      await expect(desk.changes.revert("agent:worker", linkChange)).rejects.toThrow(/draft-only/i);

      await desk.changes.setSectionDescription("guides", "Official guides", "human:owner");
      const secChanges = await desk.changes.listChanges({ limit: 1 });
      const secChange = secChanges[0]?.id;
      if (!secChange) throw new Error("expected section change id");
      await expect(desk.changes.revert("agent:worker", secChange)).rejects.toThrow(/draft-only/i);

      // 4. Positive control: draft-only agent CAN still revert its own draft concept changes
      await desk.changes.write("agent:worker", {
        id: "drafts/scratch",
        type: "Note",
        title: "Scratch",
        body: "v1",
        status: "draft",
        log: "draft 1",
      });
      const draftV2 = await desk.changes.write("agent:worker", {
        id: "drafts/scratch",
        type: "Note",
        title: "Scratch",
        body: "v2",
        status: "draft",
        expected_version: 1,
        log: "draft 2",
      });
      const revertedDraft = await desk.changes.revert("agent:worker", draftV2.change);
      expect(revertedDraft.reverted).toHaveLength(1);
      const afterDraftRevert = await desk.changes.read({ ids: ["drafts/scratch"] });
      expect(afterDraftRevert.concepts[0]?.body).toBe("v1");
    });
  });

  describe("#012 okf_import checks write access on existing live concept state", () => {
    it("rejects overwriting a task in a read-only project by swapping project in incoming frontmatter", async () => {
      const { desk } = await newDesk();
      await desk.projects.projectCreate("human:owner", {
        slug: "proj-a",
        title: "Project A",
        goal: "Read-only for worker",
      });
      await desk.projects.projectCreate("human:owner", {
        slug: "proj-b",
        title: "Project B",
        goal: "Writable for worker",
      });
      const taskA = await desk.tasks.taskCreate("human:owner", {
        title: "Protected Task",
        body: "Original body in proj-a",
        project: "projects/proj-a",
      });
      const taskB = await desk.tasks.taskCreate("human:owner", {
        title: "Writable Task",
        body: "Original body in proj-b",
        project: "projects/proj-b",
      });

      await desk.acl.set("agent:worker", "", "none");
      await desk.acl.set("agent:worker", "tasks/", "write");
      await desk.acl.set("agent:worker", "projects/proj-a", "read");
      await desk.acl.set("agent:worker", "projects/proj-b", "write");
      const workerAcl = await desk.acl.viewFor("agent:worker");

      const forgedFile = {
        path: `${taskA.id}.md`,
        content: [
          "---",
          `id: ${taskA.id}`,
          "type: Task",
          "title: Hijacked Task",
          "status: published",
          "task:",
          "  kind: task",
          "  state: open",
          "  created_by: agent:worker",
          "  project: projects/proj-b",
          "---",
          "Overwritten body",
        ].join("\n"),
      };

      // Both dryRun and live import must reject with FORBIDDEN
      await expect(
        importFiles(desk.changes, "agent:worker", [forgedFile], {
          onExisting: "update",
          dryRun: true,
          acl: workerAcl,
        }),
      ).rejects.toThrow(/Write access denied/i);

      await expect(
        importFiles(desk.changes, "agent:worker", [forgedFile], {
          onExisting: "update",
          acl: workerAcl,
        }),
      ).rejects.toThrow(/Write access denied/i);

      // Existing task in proj-a must remain untouched
      const unchanged = await desk.changes.read({ ids: [taskA.id] });
      expect(unchanged.concepts[0]?.title).toBe("Protected Task");
      expect(unchanged.concepts[0]?.task?.project).toBe("projects/proj-a");

      // Positive control: overwriting a task currently in writable proj-b succeeds
      const validFile = {
        path: `${taskB.id}.md`,
        content: [
          "---",
          `id: ${taskB.id}`,
          "type: Task",
          "title: Updated Writable Task",
          "status: published",
          "task:",
          "  kind: task",
          "  state: open",
          "  created_by: human:owner",
          "  project: projects/proj-b",
          "---",
          "Updated body",
        ].join("\n"),
      };
      const okRes = await importFiles(desk.changes, "agent:worker", [validFile], {
        onExisting: "update",
        acl: workerAcl,
      });
      expect(okRes.updated).toBe(1);
    });
  });

  describe("#009 ACL-aware task lifecycle cascades", () => {
    it("does not auto-complete, reopen, or unblock related tasks when caller lacks write access", async () => {
      const { desk } = await newDesk();

      await desk.projects.projectCreate("human:owner", {
        slug: "work",
        title: "Work",
        goal: "Shared project",
        kinds: ["epic", "task"],
      });

      // Case 1: Auto-complete parent with read-only/none ACL should NOT trigger when worker finishes child
      const lockedParent = await desk.tasks.taskCreate("human:owner", {
        title: "Locked Parent",
        body: "Parent restricted by ACL",
        project: "projects/work",
        kind: "epic",
      });
      const child1 = await desk.tasks.taskCreate("human:owner", {
        title: "Child 1",
        body: "Writable child",
        project: "projects/work",
        parent: lockedParent.id,
      });

      // Case 2: Reopen done parent with read-only/none ACL should NOT trigger when worker reopens child
      const doneParent = await desk.tasks.taskCreate("human:owner", {
        title: "Done Locked Parent",
        body: "Parent already done",
        project: "projects/work",
        kind: "epic",
      });
      const child2 = await desk.tasks.taskCreate("human:owner", {
        title: "Child 2",
        body: "Writable child 2",
        project: "projects/work",
        parent: doneParent.id,
      });
      await desk.tasks.taskClaim("human:owner", { id: doneParent.id });
      await completeTask(desk, "human:owner", child2.id, "done");
      await desk.tasks.taskUpdate("human:owner", {
        id: doneParent.id,
        state: "done",
        result: "final parent result",
      });

      // Case 3: Unblock waiting task with read-only/none ACL should NOT trigger when worker completes blocker
      const waitingTask = await desk.tasks.taskCreate("human:owner", {
        title: "Blocked Waiting Task",
        body: "Waiting task restricted by ACL",
        project: "projects/work",
      });
      const blockerTask = await desk.tasks.taskCreate("human:owner", {
        title: "Blocker Task",
        body: "Writable blocker",
        project: "projects/work",
        blocks: waitingTask.id,
      });

      // Positive control tasks (both parent and child writable)
      const writableParent = await desk.tasks.taskCreate("human:owner", {
        title: "Writable Parent",
        body: "Parent writable by worker",
        project: "projects/work",
        kind: "epic",
      });
      const writableChild = await desk.tasks.taskCreate("human:owner", {
        title: "Writable Child",
        body: "Child writable by worker",
        project: "projects/work",
        parent: writableParent.id,
      });

      await desk.acl.set("agent:worker", "", "none");
      await desk.acl.set("agent:worker", "projects/work", "write");
      await desk.acl.set("agent:worker", "tasks/", "write");
      await desk.acl.set("agent:worker", lockedParent.id, "read");
      await desk.acl.set("agent:worker", doneParent.id, "none");
      await desk.acl.set("agent:worker", waitingTask.id, "read");
      const workerAcl = await desk.acl.viewFor("agent:worker");

      // Worker completes child1 -> lockedParent must stay open
      await completeTask(desk, "agent:worker", child1.id, "child1 done", { acl: workerAcl });
      const lockedParentAfter = await desk.changes.read({ ids: [lockedParent.id] });
      expect(lockedParentAfter.concepts[0]?.task?.state).toBe("open");

      // Worker reopens child2 -> doneParent must stay done and keep its result
      await desk.tasks.taskUpdate(
        "agent:worker",
        { id: child2.id, state: "open" },
        { acl: workerAcl },
      );
      const doneParentAfter = await desk.changes.read({ ids: [doneParent.id] });
      expect(doneParentAfter.concepts[0]?.task?.state).toBe("done");
      expect(doneParentAfter.concepts[0]?.task?.result).toBe("final parent result");

      // Worker completes blockerTask -> waitingTask must stay blocked
      const compBlocker = await completeTask(
        desk,
        "agent:worker",
        blockerTask.id,
        "blocker finished",
        {
          acl: workerAcl,
        },
      );
      expect(compBlocker.unblocked_parent).toBeUndefined();
      const waitingAfter = await desk.changes.read({ ids: [waitingTask.id] });
      expect(waitingAfter.concepts[0]?.task?.state).toBe("blocked");

      // Positive control: writable parent auto-completes when worker finishes its child
      await completeTask(desk, "agent:worker", writableChild.id, "done", { acl: workerAcl });
      const writableParentAfter = await desk.changes.read({ ids: [writableParent.id] });
      expect(writableParentAfter.concepts[0]?.task?.state).toBe("done");
    });
  });

  describe("#020, #028, #040 ACL body redaction for task proposed_closure and result", () => {
    it("redacts hidden concept IDs in export (#020), as_of read (#028), and getTaskItem/listTasksPage (#040)", async () => {
      const { desk, storage } = await newDesk();
      await desk.acl.setBodyRedaction(true);

      await desk.changes.write("human:owner", {
        id: "secret/alpha",
        type: "Note",
        title: "Alpha Secret",
        body: "Top secret content",
        status: "published",
        log: "secret",
      });
      await desk.projects.projectCreate("human:owner", {
        slug: "pub",
        title: "Public Project",
        goal: "Visible",
      });

      // Task 1: pending proposed_closure mentioning hidden secret/alpha
      const closureTask = await desk.tasks.taskCreate("human:owner", {
        title: "Closure Task",
        body: "Task body",
        project: "projects/pub",
        assignee: "human:owner",
      });
      await desk.tasks.taskProposeDone("agent:worker", {
        id: closureTask.id,
        result: "Checked against secret/alpha successfully",
        comment: "See secret/alpha for details",
      });
      const histRev = await desk.changes.read({ ids: [closureTask.id] });
      const histChange = await desk.changes.history(closureTask.id);
      const proposalChangeId = histChange[0]?.change;
      if (!proposalChangeId) throw new Error("expected proposalChangeId");
      expect(histRev.concepts[0]?.task?.proposed_closure?.result).toContain("secret/alpha");

      // Task 2: completed task with result mentioning hidden secret/alpha
      const doneTask = await desk.tasks.taskCreate("human:owner", {
        title: "Completed Task",
        body: "Task body",
        project: "projects/pub",
      });
      await completeTask(
        desk,
        "human:owner",
        doneTask.id,
        "Completed using secret/alpha and [ref](/secret/alpha)",
      );

      await desk.acl.set("agent:worker", "", "none");
      await desk.acl.set("agent:worker", "tasks/", "read");
      await desk.acl.set("agent:worker", "projects/pub", "read");
      const roAcl = await desk.acl.viewFor("agent:worker");

      // #020: renderBundle (current) must redact proposed_closure and result
      const bundle = await renderBundle(storage, { acl: roAcl });
      const closureEntry = [...bundle.files.entries()].find(([p]) => p.includes(closureTask.id));
      expect(closureEntry).toBeDefined();
      expect(closureEntry?.[1]).not.toContain("secret/alpha");
      const doneEntry = [...bundle.files.entries()].find(([p]) => p.includes(doneTask.id));
      expect(doneEntry).toBeDefined();
      expect(doneEntry?.[1]).not.toContain("secret/alpha");

      // Positive control for #020: unrestricted export preserves text
      const fullBundle = await renderBundle(storage);
      const fullClosureEntry = [...fullBundle.files.entries()].find(([p]) =>
        p.includes(closureTask.id),
      );
      expect(fullClosureEntry?.[1]).toContain("secret/alpha");

      // #028: historical as_of read must redact proposed_closure (and live read too)
      const histRead = await desk.changes.read(
        { ids: [closureTask.id], as_of: proposalChangeId },
        { acl: roAcl },
      );
      expect(histRead.concepts[0]?.task?.proposed_closure?.result).not.toContain("secret/alpha");
      expect(histRead.concepts[0]?.task?.proposed_closure?.comment).not.toContain("secret/alpha");

      const liveRead = await desk.changes.read(
        { ids: [closureTask.id, doneTask.id] },
        { acl: roAcl },
      );
      const liveClosure = liveRead.concepts.find((c) => c.id === closureTask.id);
      const liveDone = liveRead.concepts.find((c) => c.id === doneTask.id);
      expect(liveClosure?.task?.proposed_closure?.result).not.toContain("secret/alpha");
      expect(liveDone?.task?.result).not.toContain("secret/alpha");

      // Positive control for #028: unrestricted historical read keeps unredacted text
      const fullHistRead = await desk.changes.read({
        ids: [closureTask.id],
        as_of: proposalChangeId,
      });
      expect(fullHistRead.concepts[0]?.task?.proposed_closure?.result).toContain("secret/alpha");

      // #040: getTaskItem and listTasksPage must redact item.result for read-only ACL
      const taskItem = await desk.tasks.getTaskItem(doneTask.id, { acl: roAcl });
      expect(taskItem?.result).toBeDefined();
      expect(taskItem?.result).not.toContain("secret/alpha");

      const taskList = await desk.tasks.listTasksPage({}, { acl: roAcl });
      const listedDone = taskList.tasks.find((i) => i.id === doneTask.id);
      expect(listedDone?.result).toBeDefined();
      expect(listedDone?.result).not.toContain("secret/alpha");

      // Positive control for #040: write access does NOT redact item.result
      await desk.acl.set("agent:worker", "tasks/", "write");
      await desk.acl.set("agent:worker", "projects/pub", "write");
      const rwAcl = await desk.acl.viewFor("agent:worker");
      const rwItem = await desk.tasks.getTaskItem(doneTask.id, { acl: rwAcl });
      expect(rwItem?.result).toContain("secret/alpha");
    });
  });

  describe("#041 public-read redacts relative markdown links in task result", () => {
    it("redacts sibling-relative markdown links to hidden tasks in listTasksPage, getTaskItem, and read", async () => {
      const { desk } = await newDesk();

      // Create a hidden sibling task and a visible sibling task under tasks/
      const hiddenSibling = await desk.tasks.taskCreate("human:owner", {
        title: "Secret Sibling Task",
        body: "Hidden task content",
      });
      const visibleSibling = await desk.tasks.taskCreate("human:owner", {
        title: "Public Sibling Task",
        body: "Visible sibling",
      });

      const hiddenSlug = hiddenSibling.id.slice("tasks/".length);
      const visibleSlug = visibleSibling.id.slice("tasks/".length);

      await desk.acl.set(ANONYMOUS_ACL_ACTOR, "", "read");
      await desk.acl.set(ANONYMOUS_ACL_ACTOR, hiddenSibling.id, "none");

      const task = await desk.tasks.taskCreate("human:owner", {
        title: "Public Task",
        body: "Public body",
      });
      await completeTask(
        desk,
        "human:owner",
        task.id,
        `Done! Hidden [x](./${hiddenSlug}) and visible [ok](./${visibleSlug})`,
      );

      const pubList = await desk.publicRead.listTasksPage({});
      const listItem = pubList.tasks.find((i) => i.id === task.id);
      expect(listItem?.result).toBeDefined();
      expect(listItem?.result).not.toContain(hiddenSlug);
      expect(listItem?.result).toContain(`./${visibleSlug}`);

      const pubItem = await desk.publicRead.getTaskItem(task.id);
      expect(pubItem?.result).toBeDefined();
      expect(pubItem?.result).not.toContain(hiddenSlug);
      expect(pubItem?.result).toContain(`./${visibleSlug}`);

      const pubConcept = await desk.publicRead.read({ ids: [task.id] });
      expect(pubConcept.concepts[0]?.task?.result).toBeDefined();
      expect(pubConcept.concepts[0]?.task?.result).not.toContain(hiddenSlug);
      expect(pubConcept.concepts[0]?.task?.result).toContain(`./${visibleSlug}`);

      const hist = await desk.changes.history(task.id);
      const histAsOf = hist[0]?.change;
      if (!histAsOf) throw new Error("expected histAsOf");
      const pubHist = await desk.publicRead.read({
        ids: [task.id],
        as_of: histAsOf,
      });
      expect(pubHist.concepts[0]?.task?.result).toBeDefined();
      expect(pubHist.concepts[0]?.task?.result).not.toContain(hiddenSlug);
      expect(pubHist.concepts[0]?.task?.result).toContain(`./${visibleSlug}`);
    });
  });
});
