import type { ExecFileLike } from "@loredesk/server";
import { describe, expect, it, vi } from "vitest";
import { CLI_VERSION, type CliIo, runCli } from "./cli.js";

function makeCaptureIo(overrides: Partial<CliIo> = {}) {
  let stdout = "";
  let stderr = "";
  const io: CliIo = {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    env: {},
    ...overrides,
  };
  return {
    io,
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

function registryFetch(version: string): typeof globalThis.fetch {
  return async () =>
    new Response(JSON.stringify({ version }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
}

describe("loredesk version & upgrade CLI", () => {
  it("prints CLI_VERSION on `loredesk version` (text and --json)", async () => {
    const cap1 = makeCaptureIo();
    const code1 = await runCli(["version"], cap1.io);
    expect(code1).toBe(0);
    expect(cap1.getStdout().trim()).toBe(CLI_VERSION);

    const cap2 = makeCaptureIo();
    const code2 = await runCli(["version", "--json"], cap2.io);
    expect(code2).toBe(0);
    expect(JSON.parse(cap2.getStdout())).toEqual({ version: CLI_VERSION });
  });

  it("checks npm registry on `loredesk version --check` (text and --json)", async () => {
    const capText = makeCaptureIo({
      env: { LOREDESK_INSTALL_METHOD: "npm-global" },
      fetch: registryFetch("9.9.9"),
    });
    const codeText = await runCli(["version", "--check"], capText.io);
    expect(codeText).toBe(0);
    expect(capText.getStdout()).toContain(`v${CLI_VERSION}`);
    expect(capText.getStdout()).toContain("v9.9.9");
    expect(capText.getStdout()).toContain("npm-global");
    expect(capText.getStdout()).toContain("npm install -g loredesk@9.9.9");

    const capJson = makeCaptureIo({
      env: { LOREDESK_INSTALL_METHOD: "pnpm-global" },
      fetch: registryFetch("9.9.9"),
    });
    const codeJson = await runCli(["version", "--check", "--json"], capJson.io);
    expect(codeJson).toBe(0);
    const parsed = JSON.parse(capJson.getStdout()) as Record<string, unknown>;
    expect(parsed.current_version).toBe(CLI_VERSION);
    expect(parsed.latest_version).toBe("9.9.9");
    expect(parsed.update_available).toBe(true);
    expect(parsed.install_method).toBe("pnpm-global");
    expect(parsed.can_self_upgrade).toBe(true);
  });

  it("prints manual command and exits 0 for non-self-upgradable install methods (npx/docker/source)", async () => {
    const execSpy = vi.fn<ExecFileLike>(async () => ({ stdout: "", stderr: "" }));
    const cap = makeCaptureIo({
      env: { LOREDESK_INSTALL_METHOD: "docker" },
      fetch: registryFetch("9.9.9"),
      execFile: execSpy,
    });
    const code = await runCli(["upgrade"], cap.io);
    expect(code).toBe(0);
    expect(execSpy).not.toHaveBeenCalled();
    expect(cap.getStdout()).toContain("docker");
    expect(cap.getStdout()).toContain(
      "docker pull ghcr.io/loredesk/loredesk:latest && docker compose up -d",
    );
  });

  it("executes mocked execFile for npm-global self-upgrade and prints result", async () => {
    const execSpy = vi.fn<ExecFileLike>(async () => ({ stdout: "ok", stderr: "" }));
    const cap = makeCaptureIo({
      env: { LOREDESK_INSTALL_METHOD: "npm-global" },
      fetch: registryFetch("9.9.9"),
      execFile: execSpy,
    });
    const code = await runCli(["upgrade", "--yes", "--json"], cap.io);
    expect(code).toBe(0);
    expect(execSpy).toHaveBeenCalledWith(
      "npm",
      ["install", "-g", "loredesk@9.9.9"],
      expect.objectContaining({ timeout: 120_000 }),
    );
    const out = JSON.parse(cap.getStdout()) as Record<string, unknown>;
    expect(out).toEqual({
      ok: true,
      upgraded: true,
      from_version: CLI_VERSION,
      target_version: "9.9.9",
      install_method: "npm-global",
    });
  });

  it("exits 0 without running execFile when already up to date", async () => {
    const execSpy = vi.fn<ExecFileLike>(async () => ({ stdout: "", stderr: "" }));
    const cap = makeCaptureIo({
      env: { LOREDESK_INSTALL_METHOD: "npm-global" },
      fetch: registryFetch(CLI_VERSION),
      execFile: execSpy,
    });
    const code = await runCli(["upgrade"], cap.io);
    expect(code).toBe(0);
    expect(execSpy).not.toHaveBeenCalled();
    expect(cap.getStdout()).toContain("Already up to date");
  });

  it("fails with exit code 1 for invalid or injection semver targets", async () => {
    const execSpy = vi.fn<ExecFileLike>(async () => ({ stdout: "", stderr: "" }));
    const cap = makeCaptureIo({
      env: { LOREDESK_INSTALL_METHOD: "npm-global" },
      execFile: execSpy,
    });
    const code = await runCli(["upgrade", "0.6.0; rm -rf /"], cap.io);
    expect(code).toBe(1);
    expect(execSpy).not.toHaveBeenCalled();
    expect(cap.getStderr()).toContain("Invalid semver target version");
  });
});
