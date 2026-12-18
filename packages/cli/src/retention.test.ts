import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFakeClock,
  openDesk,
  type RetentionStatus,
  type RetentionSummary,
} from "@loredesk/core";
import { afterEach, describe, expect, it } from "vitest";
import { formatHelp, runCli } from "./index.js";

function captureCli(argv: string[], env: Record<string, string | undefined> = {}) {
  let stdout = "";
  let stderr = "";
  return runCli(argv, {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    env,
  }).then((code) => ({ code, stdout, stderr }));
}

describe("loredesk retention CLI", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-retention-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    return dir;
  }

  it("documents retention commands in help output", () => {
    const help = formatHelp();
    expect(help).toContain("loredesk retention [status]");
    expect(help).toContain("loredesk retention enable");
    expect(help).toContain("loredesk retention disable");
    expect(help).toContain("loredesk retention run");
    expect(help).toContain("--dry-run");
    expect(help).toContain("--apply");
    expect(help).toContain("--archive-dir");
    expect(help).toContain("--archive-file");
  });

  it("rejects --url and LOREDESK_URL without touching any local database", async () => {
    const dir = await makeTempDir();
    const missingDb = join(dir, "never-created.db");

    for (const sub of [[], ["status"], ["enable"], ["disable"], ["run"]]) {
      const res = await captureCli([
        "retention",
        ...sub,
        "--db",
        missingDb,
        "--url",
        "http://127.0.0.1:4747",
      ]);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("--url is not supported");
      expect(existsSync(missingDb)).toBe(false);
    }

    const envRes = await captureCli(["retention", "status", "--db", missingDb], {
      LOREDESK_URL: "http://127.0.0.1:4747",
    });
    expect(envRes.code).toBe(1);
    expect(envRes.stderr).toContain("--url is not supported");
    expect(existsSync(missingDb)).toBe(false);
  });

  it("supports status, enable, disable, dry-run (default), and apply with JSONL archive output", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "lore.db");
    const archiveDir = join(dir, "archives");

    // Seed desk with old revisions and old events (>120 days in the past)
    const clock = createFakeClock("2025-01-01T08:00:00.000Z");
    const desk = await openDesk({ path: dbPath, clock });
    try {
      await desk.actors.addActor("human:alice", { name: "Alice" });
      await desk.actors.addActor("agent:bot", { name: "Bot" });
      await desk.changes.write("agent:bot", {
        id: "notes/cli-test",
        type: "note",
        status: "draft",
        body: "old draft 1",
      });
      clock.advance(3_600_000);
      await desk.changes.write("agent:bot", {
        id: "notes/cli-test",
        type: "note",
        status: "draft",
        body: "old draft 2 (day max)",
        expected_version: 1,
      });
      clock.set("2026-12-17T00:00:00.000Z");
      await desk.changes.write("agent:bot", {
        id: "notes/cli-test",
        type: "note",
        status: "draft",
        body: "recent draft 3",
        expected_version: 2,
      });
    } finally {
      await desk.close();
    }

    // 1. Default status is off
    const statusRes = await captureCli(["retention", "--db", dbPath, "--json"]);
    expect(statusRes.code).toBe(0);
    const status = JSON.parse(statusRes.stdout) as RetentionStatus;
    expect(status.config).toEqual({
      enabled: false,
      version_days: 30,
      event_days: 90,
      archive_dir: null,
    });
    expect(status.last_run).toBeNull();

    // Text status also works
    const statusText = await captureCli(["retention", "status", "--db", dbPath]);
    expect(statusText.code).toBe(0);
    expect(statusText.stdout).toContain("off by default");

    // 2. Rejects combining --dry-run and --apply
    const bothFlags = await captureCli([
      "retention",
      "run",
      "--dry-run",
      "--apply",
      "--db",
      dbPath,
    ]);
    expect(bothFlags.code).toBe(1);
    expect(bothFlags.stderr).toContain("Cannot combine --dry-run and --apply");

    // 3. Rejects invalid --version-days / --event-days
    const badDays = await captureCli([
      "retention",
      "enable",
      "--version-days",
      "0",
      "--db",
      dbPath,
    ]);
    expect(badDays.code).toBe(1);
    expect(badDays.stderr).toContain("INVALID_INPUT");

    // 4. Rejects --apply while disabled
    const disabledApply = await captureCli([
      "retention",
      "run",
      "--apply",
      "--archive-dir",
      archiveDir,
      "--db",
      dbPath,
    ]);
    expect(disabledApply.code).toBe(1);
    expect(disabledApply.stderr).toContain("disabled");

    // 5. Default `retention run` (no flags) runs as --dry-run even while disabled
    const defaultDryRun = await captureCli(["retention", "run", "--db", dbPath, "--json"]);
    expect(defaultDryRun.code).toBe(0);
    const drySummary = JSON.parse(defaultDryRun.stdout) as RetentionSummary;
    expect(drySummary.applied).toBe(false);
    expect(drySummary.revisions_squashed).toBe(1);
    expect(drySummary.events_archived).toBe(2);
    expect(drySummary.archive_path).toBeNull();

    // 6. Enable retention with custom settings
    const enableRes = await captureCli([
      "retention",
      "enable",
      "--version-days",
      "30",
      "--event-days",
      "90",
      "--archive-dir",
      archiveDir,
      "--db",
      dbPath,
      "--json",
    ]);
    expect(enableRes.code).toBe(0);
    expect(JSON.parse(enableRes.stdout)).toEqual({
      enabled: true,
      version_days: 30,
      event_days: 90,
      archive_dir: archiveDir,
    });

    // 7. Apply retention via CLI
    const applyRes = await captureCli(["retention", "run", "--apply", "--db", dbPath, "--json"]);
    expect(applyRes.code).toBe(0);
    const applied = JSON.parse(applyRes.stdout) as RetentionSummary;
    expect(applied.applied).toBe(true);
    expect(applied.revisions_squashed).toBe(1);
    expect(applied.events_archived).toBe(2);
    expect(applied.archive_path).not.toBeNull();
    expect(existsSync(applied.archive_path as string)).toBe(true);

    const archivedLines = (await readFile(applied.archive_path as string, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(archivedLines).toHaveLength(2);
    expect(archivedLines[0].concept_id).toBe("notes/cli-test");

    // 8. Status now shows last_run
    const afterStatus = await captureCli(["retention", "status", "--db", dbPath, "--json"]);
    expect(afterStatus.code).toBe(0);
    const parsedAfter = JSON.parse(afterStatus.stdout) as RetentionStatus;
    expect(parsedAfter.last_run).toEqual(applied);

    // 9. Disable retention
    const disableRes = await captureCli(["retention", "disable", "--db", dbPath, "--json"]);
    expect(disableRes.code).toBe(0);
    expect(JSON.parse(disableRes.stdout).enabled).toBe(false);
  });

  it("supports --archive-file and text output formatting for enable, disable, and run", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "lore.db");
    const explicitArchive = join(dir, "custom-out", "my-events.jsonl");

    const clock = createFakeClock("2025-02-01T10:00:00.000Z");
    const desk = await openDesk({ path: dbPath, clock });
    try {
      await desk.actors.addActor("agent:bot", { name: "Bot" });
      await desk.changes.write("agent:bot", {
        id: "notes/explicit",
        type: "note",
        status: "draft",
        body: "draft v1",
      });
      clock.advance(3_600_000);
      await desk.changes.write("agent:bot", {
        id: "notes/explicit",
        type: "note",
        status: "draft",
        body: "draft v2",
        expected_version: 1,
      });
    } finally {
      await desk.close();
    }

    const enableText = await captureCli(["retention", "enable", "--db", dbPath]);
    expect(enableText.code).toBe(0);
    expect(enableText.stdout).toContain("Enabled history retention");

    const dryText = await captureCli(["retention", "run", "--dry-run", "--db", dbPath]);
    expect(dryText.code).toBe(0);
    expect(dryText.stdout).toContain("dry-run (no changes made)");
    expect(existsSync(explicitArchive)).toBe(false);

    const applyText = await captureCli([
      "retention",
      "run",
      "--apply",
      "--archive-file",
      explicitArchive,
      "--db",
      dbPath,
    ]);
    expect(applyText.code).toBe(0);
    expect(applyText.stdout).toContain("Mode:         applied");
    expect(applyText.stdout).toContain(explicitArchive);
    expect(existsSync(explicitArchive)).toBe(true);

    const statusAfter = await captureCli(["retention", "status", "--db", dbPath]);
    expect(statusAfter.code).toBe(0);
    expect(statusAfter.stdout).toContain("Last archive:");

    const disableText = await captureCli(["retention", "disable", "--db", dbPath]);
    expect(disableText.code).toBe(0);
    expect(disableText.stdout).toContain("Disabled history retention");
  });

  it("enforces MAX_RETENTION_DAYS (36500) on --version-days and --event-days", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "bounds.db");

    const desk = await openDesk({ path: dbPath });
    await desk.close();

    for (const badValue of ["36501", "9007199254740991"]) {
      for (const flag of ["--version-days", "--event-days"]) {
        const enableBad = await captureCli(["retention", "enable", flag, badValue, "--db", dbPath]);
        expect(enableBad.code).toBe(1);
        expect(enableBad.stderr).toContain("INVALID_INPUT");
        expect(enableBad.stderr).toContain("36500");

        const runBad = await captureCli(["retention", "run", flag, badValue, "--db", dbPath]);
        expect(runBad.code).toBe(1);
        expect(runBad.stderr).toContain("INVALID_INPUT");
        expect(runBad.stderr).toContain("36500");
      }
    }

    const enableMax = await captureCli([
      "retention",
      "enable",
      "--version-days",
      "36500",
      "--event-days",
      "36500",
      "--db",
      dbPath,
      "--json",
    ]);
    expect(enableMax.code).toBe(0);
    expect(JSON.parse(enableMax.stdout)).toMatchObject({
      enabled: true,
      version_days: 36500,
      event_days: 36500,
    });

    const runMax = await captureCli([
      "retention",
      "run",
      "--version-days",
      "36500",
      "--event-days",
      "36500",
      "--db",
      dbPath,
      "--json",
    ]);
    expect(runMax.code).toBe(0);
    const summary = JSON.parse(runMax.stdout) as RetentionSummary;
    expect(summary.applied).toBe(false);
    expect(summary.version_days).toBe(36500);
    expect(summary.event_days).toBe(36500);
  });
});
