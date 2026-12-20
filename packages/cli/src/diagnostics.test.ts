import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDesk } from "@loredesk/core";
import { startNodeServer } from "@loredesk/server";
import { afterEach, describe, expect, it } from "vitest";
import { collectDiagnosticSecrets } from "./diagnostics.js";
import {
  type CliIo,
  createConnectEnvironment,
  type DeskDoctorReport,
  type DeskStatusReport,
  formatDeskDoctorText,
  formatDeskStatusText,
  formatHelp,
  parseCliArgs,
  redactDiagnosticSecrets,
  redactDiagnosticValue,
  runCli,
  runDeskDoctor,
  runDeskStatus,
} from "./index.js";

function createTestIo(
  homeDir: string,
  extraEnv: Record<string, string | undefined> = {},
  customFetch?: typeof globalThis.fetch,
): {
  io: CliIo;
  stdout: () => string;
  stderr: () => string;
} {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
      env: {
        HOME: homeDir,
        USERPROFILE: homeDir,
        PATH: "",
        ...extraEnv,
      },
      ...(customFetch !== undefined ? { fetch: customFetch } : {}),
    },
    stdout: () => out,
    stderr: () => err,
  };
}

function getUnusedEphemeralPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.once("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as AddressInfo;
      const port = addr.port;
      srv.close((closeErr) => {
        if (closeErr) rejectPort(closeErr);
        else resolvePort(port);
      });
    });
  });
}

describe("diagnostics: loredesk status & loredesk doctor", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function makeIsolatedDirs(): Promise<{ workDir: string; homeDir: string }> {
    const root = await mkdtemp(join(tmpdir(), "loredesk-diag-test-"));
    const workDir = join(root, "work");
    const homeDir = join(root, "home");
    await mkdir(workDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    return { workDir, homeDir };
  }

  it("advertises status and doctor in formatHelp()", () => {
    const help = formatHelp();
    expect(help).toContain("loredesk status");
    expect(help).toContain("loredesk doctor");
  });

  describe("secret redaction", () => {
    it("redacts ld_* tokens, Bearer headers, URL credentials, query params, and known env secrets", () => {
      const sample = [
        "token=ld_abc123XYZ_-99",
        "Authorization: Bearer super_bearer_secret",
        "postgres://user:supersecret@db.internal:5432/lore",
        "http://admin:topsecret@127.0.0.1:4747/api/v1/health",
        "https://onlyuser@desk.example.com/mcp",
        "https://desk.example.com/mcp?token=qtok123&password=qpass&secret=qsec&api_key=qkey1&apikey=qkey2&safe=ok",
        "custom-env-token-val",
        "admin-env-token-val",
        "ghp_githubSecretToken12345",
      ].join("\n");

      const redacted = redactDiagnosticSecrets(sample, [
        "custom-env-token-val",
        "admin-env-token-val",
      ]);

      expect(redacted).not.toContain("ld_abc123XYZ_-99");
      expect(redacted).not.toContain("super_bearer_secret");
      expect(redacted).not.toContain("supersecret");
      expect(redacted).not.toContain("topsecret");
      expect(redacted).not.toContain("onlyuser@");
      expect(redacted).not.toContain("qtok123");
      expect(redacted).not.toContain("qpass");
      expect(redacted).not.toContain("qsec");
      expect(redacted).not.toContain("qkey1");
      expect(redacted).not.toContain("qkey2");
      expect(redacted).not.toContain("custom-env-token-val");
      expect(redacted).not.toContain("admin-env-token-val");
      expect(redacted).not.toContain("ghp_githubSecretToken12345");

      expect(redacted).toContain("postgres://user:[REDACTED]@db.internal:5432/lore");
      expect(redacted).toContain("http://admin:[REDACTED]@127.0.0.1:4747/api/v1/health");
      expect(redacted).toContain("https://[REDACTED]@desk.example.com/mcp");
      expect(redacted).toContain(
        "https://desk.example.com/mcp?token=[REDACTED]&password=[REDACTED]&secret=[REDACTED]&api_key=[REDACTED]&apikey=[REDACTED]&safe=ok",
      );
      expect(redacted).toContain("Authorization: Bearer [REDACTED]");
    });

    it("recursively redacts nested objects and arrays via redactDiagnosticValue", () => {
      const value = {
        url: "http://admin:topsecret@127.0.0.1:4747",
        checks: [
          {
            detail: "Bearer ld_secret123 and postgres://user:supersecret@db.internal:5432/lore",
            hint: "env secret: my-raw-secret",
          },
        ],
        count: 42,
        ok: false,
      };
      const redacted = redactDiagnosticValue(value, ["my-raw-secret"]);
      const serialized = JSON.stringify(redacted);
      expect(serialized).not.toContain("topsecret");
      expect(serialized).not.toContain("ld_secret123");
      expect(serialized).not.toContain("supersecret");
      expect(serialized).not.toContain("my-raw-secret");
      expect(redacted.count).toBe(42);
      expect(redacted.ok).toBe(false);
    });

    it("never leaks secrets in doctor or status stdout, stderr, or --json outputs", async () => {
      const { homeDir } = await makeIsolatedDirs();
      const secrets = {
        LOREDESK_TOKEN: "ld_envTokenLeakCheck_987654321",
        LOREDESK_ADMIN_TOKEN: "adm_superSecretAdminToken_987654321",
        GITHUB_TOKEN: "ghp_superSecretGitHubToken_987654321",
      };
      const rawUrls = [
        "postgres://user:supersecret@db.internal:5432/lore",
        "http://admin:topsecret@127.0.0.1:4747",
      ];
      const forbiddenSubstrings = [
        "ld_envTokenLeakCheck_987654321",
        "adm_superSecretAdminToken_987654321",
        "ghp_superSecretGitHubToken_987654321",
        "ld_cliFlagTokenLeak_123456",
        "supersecret",
        "topsecret",
        "bearerLeakValue999",
      ];

      const leakyFetch: typeof globalThis.fetch = async (input) => {
        const target = typeof input === "string" ? input : input.toString();
        throw new Error(
          `connect failed for ${target} with Authorization: Bearer bearerLeakValue999 and ${secrets.LOREDESK_ADMIN_TOKEN} and ${secrets.GITHUB_TOKEN}`,
        );
      };

      for (const rawUrl of rawUrls) {
        for (const cmd of ["doctor", "status"] as const) {
          for (const asJson of [false, true]) {
            const t = createTestIo(homeDir, secrets, leakyFetch);
            const argv = [
              cmd,
              "--url",
              rawUrl,
              "--token",
              "ld_cliFlagTokenLeak_123456",
              ...(asJson ? ["--json"] : []),
            ];
            await runCli(argv, t.io);
            const combined = `${t.stdout()}\n${t.stderr()}`;
            for (const secret of forbiddenSubstrings) {
              expect(
                combined,
                `Expected ${cmd} (json=${String(asJson)}, url=${rawUrl}) not to leak '${secret}'`,
              ).not.toContain(secret);
            }
          }
        }
      }
    });

    it("redacts access_token, refresh_token, id_token, and client_secret as whole query param names in http:// and postgres:// URLs", () => {
      const httpUrl =
        "http://127.0.0.1:4747/mcp?access_token=QACC_000&refresh_token=QREF_000&id_token=QID_000&client_secret=QCS_000&access_token_ttl=3600&client_secret_id=public123&safe=ok";
      const pgUrl =
        "postgres://dbuser:pgpass@db.internal:5432/lore?ACCESS_TOKEN=PGACC_000&Refresh_Token=PGREF_000&Id_Token=PGID_000&Client_Secret=PGCS_000&sslmode=require";

      const collected = collectDiagnosticSecrets(
        { url: httpUrl, token: undefined },
        { LOREDESK_URL: pgUrl },
      );
      expect(collected).toEqual(
        expect.arrayContaining([
          "QACC_000",
          "QREF_000",
          "QID_000",
          "QCS_000",
          "PGACC_000",
          "PGREF_000",
          "PGID_000",
          "PGCS_000",
          "pgpass",
        ]),
      );

      const redacted = redactDiagnosticSecrets(`${httpUrl}\n${pgUrl}`);
      for (const secret of [
        "QACC_000",
        "QREF_000",
        "QID_000",
        "QCS_000",
        "PGACC_000",
        "PGREF_000",
        "PGID_000",
        "PGCS_000",
        "pgpass",
      ]) {
        expect(redacted).not.toContain(secret);
      }

      // Whole parameter names must remain intact (not partially redacted like access_[REDACTED]).
      expect(redacted).toContain(
        "http://127.0.0.1:4747/mcp?access_token=[REDACTED]&refresh_token=[REDACTED]&id_token=[REDACTED]&client_secret=[REDACTED]&access_token_ttl=3600&client_secret_id=public123&safe=ok",
      );
      expect(redacted).toContain(
        "postgres://dbuser:[REDACTED]@db.internal:5432/lore?ACCESS_TOKEN=[REDACTED]&Refresh_Token=[REDACTED]&Id_Token=[REDACTED]&Client_Secret=[REDACTED]&sslmode=require",
      );

      // Standalone secret values extracted via SENSITIVE_QUERY_NAMES are also redacted.
      const standalone = redactDiagnosticSecrets(
        "raw echo: QACC_000 QREF_000 QID_000 QCS_000",
        collected,
      );
      expect(standalone).toBe("raw echo: [REDACTED] [REDACTED] [REDACTED] [REDACTED]");
    });

    it("redacts OAuth query params across runDeskStatus and runDeskDoctor (text, --json, details, hints, errors) for http:// and postgres:// URLs", async () => {
      const { workDir, homeDir } = await makeIsolatedDirs();
      const isolatedEnv: Record<string, string | undefined> = {
        HOME: homeDir,
        USERPROFILE: homeDir,
        PATH: "",
      };

      const httpUrl =
        "http://127.0.0.1:4747?access_token=QACC_000&refresh_token=QREF_000&id_token=QID_000&client_secret=QCS_000";
      const pgUrl =
        "postgres://dbuser:pgpass@db.internal:5432/lore?access_token=QACC_000&refresh_token=QREF_000&id_token=QID_000&client_secret=QCS_000";
      const errorPgUrl =
        "postgres://erruser:errpass@db.internal:5432/lore?access_token=PGACC_000&refresh_token=PGREF_000&id_token=PGID_000&client_secret=PGCS_000&sslmode=require";

      const forbiddenSecrets = [
        "QACC_000",
        "QREF_000",
        "QID_000",
        "QCS_000",
        "PGACC_000",
        "PGREF_000",
        "PGID_000",
        "PGCS_000",
        "pgpass",
        "errpass",
      ];
      const expectedMarkers = [
        "access_token=[REDACTED]",
        "refresh_token=[REDACTED]",
        "id_token=[REDACTED]",
        "client_secret=[REDACTED]",
      ];

      const leakyFetch: typeof globalThis.fetch = async (input) => {
        const target = typeof input === "string" ? input : input.toString();
        throw new Error(
          `connect failed for ${target} (db ${errorPgUrl}) raw=QACC_000,QREF_000,QID_000,QCS_000`,
        );
      };

      for (const rawUrl of [httpUrl, pgUrl]) {
        const parsedStatus = parseCliArgs(["status", "--url", rawUrl], isolatedEnv);
        const statusReport = await runDeskStatus({
          config: parsedStatus.config,
          env: isolatedEnv,
          connectEnv: createConnectEnvironment({
            env: isolatedEnv,
            cwd: workDir,
            findInPath: () => false,
          }),
          fetch: leakyFetch,
        });
        const statusJson = JSON.stringify(statusReport);
        const statusText = formatDeskStatusText(statusReport);

        expect(statusReport.server.error).toBeDefined();
        expect(statusReport.next_steps.length).toBeGreaterThan(0);
        for (const marker of expectedMarkers) {
          expect(statusReport.server.url).toContain(marker);
          expect(statusReport.server.error).toContain(marker);
          expect(statusReport.clients.expected_target).toContain(marker);
          expect(statusReport.next_steps.map((s) => s.command).join("\n")).toContain(marker);
        }
        for (const secret of forbiddenSecrets) {
          expect(statusJson, `status JSON leaked '${secret}' for ${rawUrl}`).not.toContain(secret);
          expect(statusText, `status text leaked '${secret}' for ${rawUrl}`).not.toContain(secret);
        }

        const parsedDoctor = parseCliArgs(["doctor", "--url", rawUrl], isolatedEnv);
        const doctorReport = await runDeskDoctor({
          config: parsedDoctor.config,
          env: isolatedEnv,
          connectEnv: createConnectEnvironment({
            env: isolatedEnv,
            cwd: workDir,
            findInPath: () => false,
          }),
          fetch: leakyFetch,
        });
        const doctorJson = JSON.stringify(doctorReport);
        const doctorText = formatDeskDoctorText(doctorReport);
        const allDetails = doctorReport.checks.map((c) => c.detail).join("\n");
        const allHints = doctorReport.checks
          .map((c) => c.hint ?? "")
          .filter(Boolean)
          .join("\n");

        expect(doctorReport.ok).toBe(false);
        for (const marker of expectedMarkers) {
          expect(allDetails).toContain(marker);
          expect(allHints).toContain(marker);
        }
        for (const secret of forbiddenSecrets) {
          expect(doctorJson, `doctor JSON leaked '${secret}' for ${rawUrl}`).not.toContain(secret);
          expect(doctorText, `doctor text leaked '${secret}' for ${rawUrl}`).not.toContain(secret);
          expect(allDetails, `doctor details leaked '${secret}' for ${rawUrl}`).not.toContain(
            secret,
          );
          expect(allHints, `doctor hints leaked '${secret}' for ${rawUrl}`).not.toContain(secret);
        }

        for (const cmd of ["status", "doctor"] as const) {
          for (const asJson of [false, true]) {
            const t = createTestIo(homeDir, {}, leakyFetch);
            await runCli([cmd, "--url", rawUrl, ...(asJson ? ["--json"] : [])], t.io);
            const combined = `${t.stdout()}\n${t.stderr()}`;
            for (const secret of forbiddenSecrets) {
              expect(
                combined,
                `runCli ${cmd} (json=${String(asJson)}, url=${rawUrl}) leaked '${secret}'`,
              ).not.toContain(secret);
            }
            for (const marker of expectedMarkers) {
              expect(combined).toContain(marker);
            }
          }
        }
      }
    });

    it("redacts OAuth query params in MCP JSON-RPC error strings via injected fetch in runDeskDoctor", async () => {
      const { workDir, homeDir } = await makeIsolatedDirs();
      const isolatedEnv: Record<string, string | undefined> = {
        HOME: homeDir,
        USERPROFILE: homeDir,
        PATH: "",
      };

      const rawUrl =
        "http://127.0.0.1:4747?access_token=QACC_000&refresh_token=QREF_000&id_token=QID_000&client_secret=QCS_000";
      const mcpHttpUrl =
        "http://127.0.0.1:4747/mcp?access_token=MCPACC_000&refresh_token=MCPREF_000&id_token=MCPID_000&client_secret=MCPCS_000";
      const mcpPgUrl =
        "postgres://svc:pgsecret@db.internal:5432/lore?access_token=PGACC_000&refresh_token=PGREF_000&id_token=PGID_000&client_secret=PGCS_000";

      const forbiddenSecrets = [
        "QACC_000",
        "QREF_000",
        "QID_000",
        "QCS_000",
        "MCPACC_000",
        "MCPREF_000",
        "MCPID_000",
        "MCPCS_000",
        "PGACC_000",
        "PGREF_000",
        "PGID_000",
        "PGCS_000",
        "pgsecret",
      ];

      const mockFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/api/v1/health")) {
          return Response.json({
            ok: true,
            desk_id: "desk_0123456789abcdef0123456789abcdef",
            auth: "token",
          });
        }
        if (url.endsWith("/mcp")) {
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            error: {
              code: -32000,
              message: `upstream failed for ${mcpHttpUrl} and ${mcpPgUrl} (echo QACC_000 QREF_000 QID_000 QCS_000)`,
            },
          });
        }
        return new Response("not found", { status: 404 });
      };

      const parsed = parseCliArgs(["doctor", "--url", rawUrl], isolatedEnv);
      const report = await runDeskDoctor({
        config: parsed.config,
        env: isolatedEnv,
        connectEnv: createConnectEnvironment({
          env: isolatedEnv,
          cwd: workDir,
          findInPath: () => false,
        }),
        fetch: mockFetch,
      });

      expect(report.ok).toBe(false);
      expect(report.checks.find((c) => c.id === "server")?.status).toBe("pass");
      const mcpCheck = report.checks.find((c) => c.id === "mcp");
      expect(mcpCheck?.status).toBe("fail");
      expect(mcpCheck?.detail).toContain("JSON-RPC error:");
      expect(mcpCheck?.detail).toContain(
        "http://127.0.0.1:4747/mcp?access_token=[REDACTED]&refresh_token=[REDACTED]&id_token=[REDACTED]&client_secret=[REDACTED]",
      );
      expect(mcpCheck?.detail).toContain(
        "postgres://svc:[REDACTED]@db.internal:5432/lore?access_token=[REDACTED]&refresh_token=[REDACTED]&id_token=[REDACTED]&client_secret=[REDACTED]",
      );
      expect(mcpCheck?.hint).toContain("access_token=[REDACTED]");
      expect(mcpCheck?.hint).toContain("refresh_token=[REDACTED]");
      expect(mcpCheck?.hint).toContain("id_token=[REDACTED]");
      expect(mcpCheck?.hint).toContain("client_secret=[REDACTED]");

      const reportJson = JSON.stringify(report);
      const reportText = formatDeskDoctorText(report);
      for (const secret of forbiddenSecrets) {
        expect(reportJson, `doctor JSON leaked '${secret}'`).not.toContain(secret);
        expect(reportText, `doctor text leaked '${secret}'`).not.toContain(secret);
      }

      for (const asJson of [false, true]) {
        const t = createTestIo(homeDir, {}, mockFetch);
        const code = await runCli(["doctor", "--url", rawUrl, ...(asJson ? ["--json"] : [])], t.io);
        expect(code).toBe(1);
        const combined = `${t.stdout()}\n${t.stderr()}`;
        expect(combined).toContain("JSON-RPC error:");
        for (const secret of forbiddenSecrets) {
          expect(
            combined,
            `runCli doctor (json=${String(asJson)}) leaked '${secret}'`,
          ).not.toContain(secret);
        }
      }
    });
  });

  describe("loredesk doctor", () => {
    it("passes all 6 checks (exit 0) for a healthy live local server + DB + MCP + connected client", async () => {
      const { workDir, homeDir } = await makeIsolatedDirs();
      const dbPath = join(workDir, "lore.db");

      const server = await startNodeServer({ dbPath, host: "127.0.0.1", port: 0 });
      cleanups.push(() => server.close());

      // Configure Claude Code in isolated HOME pointing at this custom DB
      await writeFile(
        join(homeDir, ".claude.json"),
        `${JSON.stringify(
          {
            mcpServers: {
              loredesk: {
                command: "npx",
                args: ["-y", "loredesk", "mcp", "--as", "agent:claude-code", "--db", dbPath],
              },
            },
          },
          null,
          2,
        )}\n`,
        "utf8",
      );

      // JSON output via runCli
      const jsonRun = createTestIo(homeDir);
      const jsonCode = await runCli(["doctor", "--db", dbPath, "--json"], jsonRun.io);
      expect(jsonCode).toBe(0);
      expect(jsonRun.stderr()).toBe("");
      const report = JSON.parse(jsonRun.stdout()) as DeskDoctorReport;
      expect(report.ok).toBe(true);
      expect(report.exit_code).toBe(0);
      expect(report.mode).toBe("local");
      expect(report.summary).toEqual({ pass: 6, warn: 0, fail: 0 });
      expect(report.checks.map((c) => c.id)).toEqual([
        "node_version",
        "database",
        "server",
        "mcp",
        "port",
        "clients",
      ]);
      for (const check of report.checks) {
        expect(check.status, `check ${check.id}: ${check.detail}`).toBe("pass");
      }

      // Text output via runCli
      const textRun = createTestIo(homeDir);
      const textCode = await runCli(["doctor", "--db", dbPath], textRun.io);
      expect(textCode).toBe(0);
      expect(textRun.stdout()).toContain("[PASS] Node.js version");
      expect(textRun.stdout()).toContain("[PASS] Database");
      expect(textRun.stdout()).toContain("[PASS] Server");
      expect(textRun.stdout()).toContain("[PASS] MCP endpoint");
      expect(textRun.stdout()).toContain("[PASS] Port");
      expect(textRun.stdout()).toContain("[PASS] AI clients");
      expect(textRun.stdout()).toContain("Summary: 6 passed, 0 warning(s), 0 failed");
    });

    it("fails node_version check with upgrade hint when Node version < 22.16.0", async () => {
      const { workDir, homeDir } = await makeIsolatedDirs();
      const dbPath = join(workDir, "lore.db");
      const server = await startNodeServer({ dbPath, host: "127.0.0.1", port: 0 });
      cleanups.push(() => server.close());

      const parsed = parseCliArgs(["doctor", "--db", dbPath], { HOME: homeDir, PATH: "" });
      const report = await runDeskDoctor({
        config: parsed.config,
        explicitDb: parsed.flags.explicitDb,
        env: { HOME: homeDir, PATH: "" },
        connectEnv: createConnectEnvironment({
          env: { HOME: homeDir, PATH: "" },
          cwd: workDir,
          findInPath: () => false,
        }),
        nodeVersion: "20.18.1",
      });

      expect(report.ok).toBe(false);
      expect(report.exit_code).toBe(1);
      const nodeCheck = report.checks.find((c) => c.id === "node_version");
      expect(nodeCheck?.status).toBe("fail");
      expect(nodeCheck?.hint).toBe("Upgrade Node.js to >= 22.16.0 (required by Loredesk)");
    });

    it("fails missing database check with hint and NEVER creates the DB file", async () => {
      const { workDir, homeDir } = await makeIsolatedDirs();
      const missingDb = join(workDir, "does-not-exist.db");
      const unusedPort = await getUnusedEphemeralPort();

      const run = createTestIo(homeDir);
      const code = await runCli(
        ["doctor", "--db", missingDb, "--port", String(unusedPort), "--json"],
        run.io,
      );

      expect(code).toBe(1);
      expect(existsSync(missingDb)).toBe(false);

      const report = JSON.parse(run.stdout()) as DeskDoctorReport;
      const dbCheck = report.checks.find((c) => c.id === "database");
      expect(dbCheck?.status).toBe("fail");
      expect(dbCheck?.hint).toContain("loredesk init");
      expect(dbCheck?.hint).toContain("loredesk serve --db");
    });

    it("fails missing parent directory check with mkdir -p hint", async () => {
      const { workDir, homeDir } = await makeIsolatedDirs();
      const nestedDb = join(workDir, "nonexistent-dir", "lore.db");
      const unusedPort = await getUnusedEphemeralPort();

      const run = createTestIo(homeDir);
      const code = await runCli(
        ["doctor", "--db", nestedDb, "--port", String(unusedPort), "--json"],
        run.io,
      );

      expect(code).toBe(1);
      expect(existsSync(nestedDb)).toBe(false);
      const report = JSON.parse(run.stdout()) as DeskDoctorReport;
      const dbCheck = report.checks.find((c) => c.id === "database");
      expect(dbCheck?.status).toBe("fail");
      expect(dbCheck?.hint).toContain("mkdir -p");
    });

    it("fails read-only database check with chmod u+w hint", async () => {
      const { workDir, homeDir } = await makeIsolatedDirs();
      const dbPath = join(workDir, "readonly.db");
      const desk = await openDesk({ path: dbPath });
      await desk.close();

      await chmod(dbPath, 0o444);
      cleanups.push(() => chmod(dbPath, 0o644).catch(() => {}));

      const unusedPort = await getUnusedEphemeralPort();
      const run = createTestIo(homeDir);
      const code = await runCli(
        ["doctor", "--db", dbPath, "--port", String(unusedPort), "--json"],
        run.io,
      );

      expect(code).toBe(1);
      const report = JSON.parse(run.stdout()) as DeskDoctorReport;
      const dbCheck = report.checks.find((c) => c.id === "database");
      expect(dbCheck?.status).toBe("fail");
      expect(dbCheck?.detail).toContain("read-only");
      expect(dbCheck?.hint).toContain("chmod u+w");
    });

    it("fails corrupt database check cleanly with fix hint", async () => {
      const { workDir, homeDir } = await makeIsolatedDirs();
      const dbPath = join(workDir, "corrupt.db");
      await writeFile(dbPath, "this is definitely not a valid sqlite database file!\n", "utf8");

      const unusedPort = await getUnusedEphemeralPort();
      const run = createTestIo(homeDir);
      const code = await runCli(
        ["doctor", "--db", dbPath, "--port", String(unusedPort), "--json"],
        run.io,
      );

      expect(code).toBe(1);
      const report = JSON.parse(run.stdout()) as DeskDoctorReport;
      const dbCheck = report.checks.find((c) => c.id === "database");
      expect(dbCheck?.status).toBe("fail");
      expect(dbCheck?.hint).toBeDefined();
    });

    it("fails server and mcp checks with loredesk serve hint when server is unreachable", async () => {
      const { workDir, homeDir } = await makeIsolatedDirs();
      const dbPath = join(workDir, "lore.db");
      const desk = await openDesk({ path: dbPath });
      await desk.close();

      const unusedPort = await getUnusedEphemeralPort();
      const run = createTestIo(homeDir);
      const code = await runCli(
        ["doctor", "--db", dbPath, "--port", String(unusedPort), "--json"],
        run.io,
      );

      expect(code).toBe(1);
      const report = JSON.parse(run.stdout()) as DeskDoctorReport;
      expect(report.checks.find((c) => c.id === "database")?.status).toBe("pass");
      const serverCheck = report.checks.find((c) => c.id === "server");
      expect(serverCheck?.status).toBe("fail");
      expect(serverCheck?.hint).toContain("loredesk serve");
      const mcpCheck = report.checks.find((c) => c.id === "mcp");
      expect(mcpCheck?.status).toBe("fail");
      expect(mcpCheck?.detail).toContain("Skipped: server is not reachable");
      expect(mcpCheck?.hint).toContain("Start the server first: loredesk serve");
      expect(report.checks.find((c) => c.id === "port")?.status).toBe("pass");
    });

    it("fails mcp check with 401 token hint in --require-token mode and passes when token is provided", async () => {
      const { workDir, homeDir } = await makeIsolatedDirs();
      const dbPath = join(workDir, "token.db");

      const desk = await openDesk({ path: dbPath });
      const issued = await desk.actors.issueToken("agent:local", { name: "Local" });
      await desk.close();
      expect(issued.token).toBeDefined();

      const server = await startNodeServer({
        dbPath,
        host: "127.0.0.1",
        port: 0,
        requireToken: true,
      });
      cleanups.push(() => server.close());

      // Without token -> MCP fails with 401 + exact hint
      const unauthRun = createTestIo(homeDir);
      const unauthCode = await runCli(["doctor", "--db", dbPath, "--json"], unauthRun.io);
      expect(unauthCode).toBe(1);
      const unauthReport = JSON.parse(unauthRun.stdout()) as DeskDoctorReport;
      expect(unauthReport.checks.find((c) => c.id === "server")?.status).toBe("pass");
      const unauthMcp = unauthReport.checks.find((c) => c.id === "mcp");
      expect(unauthMcp?.status).toBe("fail");
      expect(unauthMcp?.hint).toBe(
        "Set LOREDESK_TOKEN or pass --token <token> (create one with: loredesk actor add agent:local --print-token)",
      );

      // With valid token -> MCP passes (exit 0; clients warn doesn't fail)
      const authRun = createTestIo(homeDir);
      const authCode = await runCli(
        ["doctor", "--db", dbPath, "--token", issued.token ?? "", "--json"],
        authRun.io,
      );
      expect(authCode).toBe(0);
      expect(authRun.stdout()).not.toContain(issued.token ?? "never");
      const authReport = JSON.parse(authRun.stdout()) as DeskDoctorReport;
      expect(authReport.checks.find((c) => c.id === "mcp")?.status).toBe("pass");
    });

    it("fails mcp check with 404 --no-mcp hint when server disables MCP HTTP", async () => {
      const { workDir, homeDir } = await makeIsolatedDirs();
      const dbPath = join(workDir, "no-mcp.db");

      const server = await startNodeServer({
        dbPath,
        host: "127.0.0.1",
        port: 0,
        mcp: false,
      });
      cleanups.push(() => server.close());

      const run = createTestIo(homeDir);
      const code = await runCli(["doctor", "--db", dbPath, "--json"], run.io);
      expect(code).toBe(1);
      const report = JSON.parse(run.stdout()) as DeskDoctorReport;
      expect(report.checks.find((c) => c.id === "server")?.status).toBe("pass");
      const mcpCheck = report.checks.find((c) => c.id === "mcp");
      expect(mcpCheck?.status).toBe("fail");
      expect(mcpCheck?.hint).toContain("Restart server without --no-mcp: loredesk serve");
    });

    it("parses SSE MCP initialize responses in remote mode", async () => {
      const { homeDir } = await makeIsolatedDirs();
      const mockFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/api/v1/health")) {
          return Response.json({
            ok: true,
            desk_id: "desk_0123456789abcdef0123456789abcdef",
            auth: "token",
          });
        }
        if (url.endsWith("/mcp")) {
          const sse = [
            "event: message",
            `data: ${JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: {},
                serverInfo: { name: "loredesk", version: "0.3.0" },
              },
            })}`,
            "",
            "",
          ].join("\n");
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response("not found", { status: 404 });
      };

      const run = createTestIo(homeDir, {}, mockFetch);
      const code = await runCli(["doctor", "--url", "https://desk.example.com", "--json"], run.io);
      expect(code).toBe(0);
      const report = JSON.parse(run.stdout()) as DeskDoctorReport;
      expect(report.mode).toBe("remote");
      expect(report.checks.find((c) => c.id === "database")?.status).toBe("pass");
      expect(report.checks.find((c) => c.id === "server")?.status).toBe("pass");
      expect(report.checks.find((c) => c.id === "mcp")?.status).toBe("pass");
      expect(report.checks.find((c) => c.id === "port")?.status).toBe("pass");
    });

    it("detects real port conflict on ephemeral port and suggests --port <port+1>", async () => {
      const { workDir, homeDir } = await makeIsolatedDirs();
      const dbPath = join(workDir, "conflict.db");
      const desk = await openDesk({ path: dbPath });
      await desk.close();

      // Bind a real non-Loredesk TCP server on an ephemeral port
      const openSockets = new Set<import("node:net").Socket>();
      const blocker = createServer((socket) => {
        openSockets.add(socket);
        socket.once("close", () => openSockets.delete(socket));
        socket.end(
          "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
        );
      });
      await new Promise<void>((resolveListen, rejectListen) => {
        blocker.once("error", rejectListen);
        blocker.listen(0, "127.0.0.1", () => resolveListen());
      });
      cleanups.push(
        () =>
          new Promise<void>((resolveClose) => {
            for (const s of openSockets) s.destroy();
            blocker.close(() => resolveClose());
          }),
      );
      const conflictPort = (blocker.address() as AddressInfo).port;

      const run = createTestIo(homeDir);
      const code = await runCli(
        ["doctor", "--db", dbPath, "--port", String(conflictPort), "--json"],
        run.io,
      );
      expect(code).toBe(1);
      const report = JSON.parse(run.stdout()) as DeskDoctorReport;
      const portCheck = report.checks.find((c) => c.id === "port");
      expect(portCheck?.status).toBe("fail");
      expect(portCheck?.hint).toContain(`--port ${conflictPort + 1}`);
    });

    it("fails server and port checks when a different Loredesk database is served on target port", async () => {
      const { workDir, homeDir } = await makeIsolatedDirs();
      const dbA = join(workDir, "a.db");
      const dbB = join(workDir, "b.db");

      const deskB = await openDesk({ path: dbB });
      await deskB.close();

      const serverA = await startNodeServer({ dbPath: dbA, host: "127.0.0.1", port: 0 });
      cleanups.push(() => serverA.close());
      const portA = Number(new URL(serverA.url).port);

      const run = createTestIo(homeDir);
      const code = await runCli(["doctor", "--db", dbB, "--port", String(portA), "--json"], run.io);
      expect(code).toBe(1);
      const report = JSON.parse(run.stdout()) as DeskDoctorReport;
      const serverCheck = report.checks.find((c) => c.id === "server");
      expect(serverCheck?.status).toBe("fail");
      expect(serverCheck?.detail).toContain("serving a different Loredesk database");
      expect(serverCheck?.hint).toContain("loredesk serve --db");
      const portCheck = report.checks.find((c) => c.id === "port");
      expect(portCheck?.status).toBe("fail");
      expect(portCheck?.hint).toContain(`--port ${portA + 1}`);
    });

    it("fails clients check when a detected client points at an outdated DB or URL", async () => {
      const { workDir, homeDir } = await makeIsolatedDirs();
      const dbPath = join(workDir, "current.db");
      const oldDbPath = join(workDir, "old.db");

      const server = await startNodeServer({ dbPath, host: "127.0.0.1", port: 0 });
      cleanups.push(() => server.close());

      // Claude Code points at oldDbPath instead of dbPath
      await writeFile(
        join(homeDir, ".claude.json"),
        `${JSON.stringify(
          {
            mcpServers: {
              loredesk: {
                command: "npx",
                args: ["-y", "loredesk", "mcp", "--as", "agent:claude-code", "--db", oldDbPath],
              },
            },
          },
          null,
          2,
        )}\n`,
        "utf8",
      );

      const run = createTestIo(homeDir);
      const code = await runCli(["doctor", "--db", dbPath, "--json"], run.io);
      expect(code).toBe(1);
      const report = JSON.parse(run.stdout()) as DeskDoctorReport;
      const clientsCheck = report.checks.find((c) => c.id === "clients");
      expect(clientsCheck?.status).toBe("fail");
      expect(clientsCheck?.hint).toContain("loredesk connect --client claude-code");

      const formatted = formatDeskDoctorText(report);
      expect(formatted).toContain("[FAIL] AI clients");
      expect(formatted).toContain("Fix: loredesk connect --client claude-code");
    });
  });

  describe("loredesk status", () => {
    it("reports missing DB without creating the file and provides actionable next_steps", async () => {
      const { workDir, homeDir } = await makeIsolatedDirs();
      const missingDb = join(workDir, "missing.db");
      const unusedPort = await getUnusedEphemeralPort();

      const run = createTestIo(homeDir);
      const code = await runCli(
        ["status", "--db", missingDb, "--port", String(unusedPort), "--json"],
        run.io,
      );

      expect(code).toBe(0);
      expect(existsSync(missingDb)).toBe(false);

      const report = JSON.parse(run.stdout()) as DeskStatusReport;
      expect(report.mode).toBe("local");
      expect(report.db.exists).toBe(false);
      expect(report.db.readable).toBe(false);
      expect(report.counts).toBeNull();
      expect(report.onboarding).toBe("empty");
      expect(report.server.running).toBe(false);
      expect(report.next_steps.some((s) => s.command.includes("loredesk init"))).toBe(true);
      expect(report.next_steps.some((s) => s.command.includes("loredesk serve"))).toBe(true);

      const text = formatDeskStatusText(report);
      expect(text).toContain("not created yet");
      expect(text).toContain("Next steps:");
    });

    it("reports empty desk accurately with onboarding=empty and import/connect next steps", async () => {
      const { workDir, homeDir } = await makeIsolatedDirs();
      const dbPath = join(workDir, "empty.db");
      const desk = await openDesk({ path: dbPath });
      await desk.close();

      const unusedPort = await getUnusedEphemeralPort();
      const run = createTestIo(homeDir);
      const code = await runCli(
        ["status", "--db", dbPath, "--port", String(unusedPort), "--json"],
        run.io,
      );
      expect(code).toBe(0);

      const report = JSON.parse(run.stdout()) as DeskStatusReport;
      expect(report.db.exists).toBe(true);
      expect(report.db.readable).toBe(true);
      expect(report.db.schema_version).toBeGreaterThanOrEqual(19);
      expect(report.db.desk_id).toMatch(/^desk_[0-9a-f]{32}$/);
      expect(report.counts).toEqual({
        concepts: 0,
        tasks: { total: 0, open: 0, waiting_on: 0, blocked: 0 },
        actors: 0,
        connected_agents: 0,
      });
      expect(report.onboarding).toBe("empty");
      expect(report.next_steps.some((s) => s.command.includes("loredesk import"))).toBe(true);
      expect(report.next_steps.some((s) => s.command.includes("loredesk connect"))).toBe(true);
    });

    it("reports active desk counts (concepts, open/waiting_on/blocked tasks, actors) and live server in < 1000ms", async () => {
      const { workDir, homeDir } = await makeIsolatedDirs();
      const dbPath = join(workDir, "active.db");

      const desk = await openDesk({ path: dbPath });
      await desk.actors.addActor("human:alice", { name: "Alice" });
      await desk.actors.addActor("agent:coder", { name: "Coder" });
      await desk.changes.write("human:alice", {
        id: "guides/welcome",
        type: "Concept",
        title: "Welcome",
        body: "Hello Loredesk.",
      });
      const mainTask = await desk.tasks.taskCreate("agent:coder", {
        title: "Ship release",
        body: "Prepare and tag release.",
        assignee: "agent:coder",
      });
      // Create a blocking question waiting on human:alice (parks mainTask in blocked state)
      await desk.tasks.taskCreate("agent:coder", {
        title: "Approve pricing?",
        body: "Confirm pricing tiers before release.",
        assignee: "human:alice",
        blocks: mainTask.id,
      });
      await desk.tasks.taskCreate("human:alice", {
        title: "Write changelog",
        body: "Summarize key changes.",
        assignee: "agent:coder",
      });
      await desk.close();

      const server = await startNodeServer({ dbPath, host: "127.0.0.1", port: 0 });
      cleanups.push(() => server.close());

      await writeFile(
        join(homeDir, ".claude.json"),
        `${JSON.stringify(
          {
            mcpServers: {
              loredesk: {
                command: "npx",
                args: ["-y", "loredesk", "mcp", "--as", "agent:claude-code", "--db", dbPath],
              },
            },
          },
          null,
          2,
        )}\n`,
        "utf8",
      );

      const startedAt = performance.now();
      const run = createTestIo(homeDir);
      const code = await runCli(["status", "--db", dbPath, "--json"], run.io);
      const elapsedMs = performance.now() - startedAt;

      expect(code).toBe(0);
      expect(elapsedMs).toBeLessThan(1000);

      const report = JSON.parse(run.stdout()) as DeskStatusReport;
      expect(report.mode).toBe("local");
      expect(report.db.exists).toBe(true);
      expect(report.db.readable).toBe(true);
      expect(report.server.running).toBe(true);
      expect(report.server.url).toBe(server.url);
      expect(report.server.desk_id_match).toBe(true);
      expect(report.onboarding).toBe("ready");
      expect(report.counts).toEqual({
        concepts: 4, // 1 guide + 3 task concepts
        tasks: {
          total: 3,
          open: 2, // blocker + changelog
          waiting_on: 1, // open blocker with blocks != null
          blocked: 1, // mainTask parked in blocked state
        },
        actors: 2,
        connected_agents: 1,
      });
      expect(report.clients.detected).toBe(1);
      expect(report.clients.connected).toBe(1);
      expect(report.next_steps).toEqual([]);

      // Text formatting
      const textRun = createTestIo(homeDir);
      const textCode = await runCli(["status", "--db", dbPath], textRun.io);
      expect(textCode).toBe(0);
      expect(textRun.stdout()).toContain("running at");
      expect(textRun.stdout()).toContain("Onboarding: ready");
      expect(textRun.stdout()).toContain(
        "Tasks:      3 total (2 open, 1 waiting on answer, 1 blocked)",
      );
      expect(textRun.stdout()).toContain("Claude Code: connected");
    });

    it("supports remote --url mode without touching local DB", async () => {
      const { workDir, homeDir } = await makeIsolatedDirs();
      const dbPath = join(workDir, "remote-backing.db");
      const server = await startNodeServer({ dbPath, host: "127.0.0.1", port: 0 });
      cleanups.push(() => server.close());

      const parsed = parseCliArgs(["status", "--url", server.url], { HOME: homeDir, PATH: "" });
      const report = await runDeskStatus({
        config: parsed.config,
        env: { HOME: homeDir, PATH: "" },
        connectEnv: createConnectEnvironment({
          env: { HOME: homeDir, PATH: "" },
          cwd: workDir,
          findInPath: () => false,
        }),
      });

      expect(report.mode).toBe("remote");
      expect(report.db.path).toBeNull();
      expect(report.server.running).toBe(true);
      expect(report.server.url).toBe(server.url);
      expect(report.server.desk_id).toMatch(/^desk_[0-9a-f]{32}$/);
      expect(report.counts).toBeNull();
      expect(report.next_steps.some((s) => s.command.includes(`loredesk connect --url`))).toBe(
        true,
      );
    });

    it("handles corrupt local DB gracefully without crashing", async () => {
      const { workDir, homeDir } = await makeIsolatedDirs();
      const dbPath = join(workDir, "corrupt.db");
      await writeFile(dbPath, "corrupt garbage bytes", "utf8");
      const unusedPort = await getUnusedEphemeralPort();

      const run = createTestIo(homeDir);
      const code = await runCli(
        ["status", "--db", dbPath, "--port", String(unusedPort), "--json"],
        run.io,
      );
      expect(code).toBe(0);
      const report = JSON.parse(run.stdout()) as DeskStatusReport;
      expect(report.db.exists).toBe(true);
      expect(report.db.readable).toBe(false);
      expect(report.counts).toBeNull();
      expect(report.next_steps.some((s) => s.command.includes("loredesk doctor"))).toBe(true);
    });
  });
});
