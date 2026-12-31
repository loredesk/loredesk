import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactGitCredentials } from "./validation.js";

export const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024;
const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

const STRIPPED_GIT_ENV_KEYS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_SSH_COMMAND",
  "GIT_SSH",
  "GIT_EXEC_PATH",
  "GIT_TEMPLATE_DIR",
  "GIT_ASKPASS",
  "GIT_ASKPASS_REQUIRE",
]);

export interface RunGitOptions {
  cwd?: string;
  authToken?: string | null;
  allowLocalRemote?: boolean;
  timeoutMs?: number;
  gitBinary?: string;
}

export interface RunGitResult {
  stdout: string;
  stderr: string;
}

export type GitRunner = (args: readonly string[], options?: RunGitOptions) => Promise<RunGitResult>;

export class GitCommandError extends Error {
  readonly exitCode: number | string | null;
  readonly stdout: string;
  readonly stderr: string;

  constructor(message: string, exitCode: number | string | null, stdout: string, stderr: string) {
    super(message);
    this.name = "GitCommandError";
    this.exitCode = exitCode;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

function buildSanitizedGitEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (STRIPPED_GIT_ENV_KEYS.has(key)) continue;
    if (key.startsWith("GIT_CONFIG_KEY_") || key.startsWith("GIT_CONFIG_VALUE_")) continue;
    env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = NULL_DEVICE;
  for (const [key, value] of Object.entries(extra)) {
    env[key] = value;
  }
  return env;
}

function buildHardenedGitArgs(args: readonly string[], allowLocalRemote: boolean): string[] {
  const prefix = [
    "-c",
    "protocol.ext.allow=never",
    "-c",
    `core.hooksPath=${NULL_DEVICE}`,
    "-c",
    "core.symlinks=false",
    "-c",
    "credential.helper=",
  ];
  if (!allowLocalRemote) {
    prefix.push("-c", "protocol.file.allow=never");
  }
  return [...prefix, ...args];
}

function execFileAsync(
  file: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env: NodeJS.ProcessEnv;
    timeout: number;
    maxBuffer: number;
  },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        env: options.env,
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const enriched = Object.assign(error, {
            stdout: typeof stdout === "string" ? stdout : "",
            stderr: typeof stderr === "string" ? stderr : "",
          });
          reject(enriched);
          return;
        }
        resolve({
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : "",
        });
      },
    );
  });
}

/**
 * Executes `git` safely via `execFile` (never a shell) with hardened config flags,
 * ephemeral `0o700` `GIT_ASKPASS` for HTTPS tokens, and mandatory credential redaction.
 */
export async function runGit(
  args: readonly string[],
  options: RunGitOptions = {},
): Promise<RunGitResult> {
  const allowLocalRemote = options.allowLocalRemote === true;
  const authToken =
    typeof options.authToken === "string" && options.authToken.length > 0
      ? options.authToken
      : undefined;
  const timeout = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const gitBinary = options.gitBinary ?? "git";

  let askpassDir: string | undefined;
  const extraEnv: Record<string, string> = {};

  try {
    if (authToken !== undefined) {
      askpassDir = await mkdtemp(join(tmpdir(), "loredesk-git-askpass-"));
      await chmod(askpassDir, 0o700);
      const scriptPath = join(askpassDir, "askpass.sh");
      const script = [
        "#!/bin/sh",
        'case "$1" in',
        "  *Username*|*username*) printf '%s\\n' 'x-access-token' ;;",
        "  *) printf '%s\\n' \"$LOREDESK_GIT_ASKPASS_TOKEN\" ;;",
        "esac",
        "",
      ].join("\n");
      await writeFile(scriptPath, script, { encoding: "utf8", mode: 0o700 });
      await chmod(scriptPath, 0o700);
      extraEnv.GIT_ASKPASS = scriptPath;
      extraEnv.GIT_ASKPASS_REQUIRE = "force";
      extraEnv.LOREDESK_GIT_ASKPASS_TOKEN = authToken;
    }

    const fullArgs = buildHardenedGitArgs(args, allowLocalRemote);
    const env = buildSanitizedGitEnv(extraEnv);
    const result = await execFileAsync(gitBinary, fullArgs, {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      env,
      timeout,
      maxBuffer: MAX_GIT_OUTPUT_BYTES,
    });

    return {
      stdout: redactGitCredentials(result.stdout, [authToken]),
      stderr: redactGitCredentials(result.stderr, [authToken]),
    };
  } catch (error) {
    const err = error as {
      code?: number | string | null;
      message?: string;
      stdout?: string;
      stderr?: string;
    };
    const rawStderr = typeof err.stderr === "string" ? err.stderr : "";
    const rawStdout = typeof err.stdout === "string" ? err.stdout : "";
    const rawMessage =
      rawStderr.trim() ||
      rawStdout.trim() ||
      (typeof err.message === "string" ? err.message : "git command failed");
    const redactedMessage = redactGitCredentials(rawMessage, [authToken]);
    const redactedStderr = redactGitCredentials(rawStderr, [authToken]);
    const redactedStdout = redactGitCredentials(rawStdout, [authToken]);
    throw new GitCommandError(redactedMessage, err.code ?? null, redactedStdout, redactedStderr);
  } finally {
    if (askpassDir !== undefined) {
      await rm(askpassDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
