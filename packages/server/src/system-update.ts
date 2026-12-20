import { execFile as nodeExecFile } from "node:child_process";
import { existsSync as nodeExistsSync, readFileSync as nodeReadFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  INSTALL_METHODS,
  type InstallMethod,
  LoredeskError,
  type SystemUpdateInfo,
  type SystemUpgradeResponse,
  type UpdateStatus,
} from "@loredesk/core";
import { MCP_SERVER_VERSION } from "./mcp/server.js";

const execFileAsync = promisify(nodeExecFile);

export const STRICT_SEMVER_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
export const DEFAULT_REGISTRY_URL = "https://registry.npmjs.org/loredesk/latest";
export const DEFAULT_UPDATE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_UPDATE_TIMEOUT_MS = 3_000;
export const DEFAULT_UPGRADE_EXEC_TIMEOUT_MS = 120_000;
export const DEFAULT_RESTART_DELAY_MS = 150;

const VALID_INSTALL_METHOD_SET = new Set<string>(INSTALL_METHODS);

export interface ExecFileOptions {
  timeout?: number;
  windowsHide?: boolean;
}

export interface ExecFileResult {
  stdout: string;
  stderr: string;
}

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
) => Promise<ExecFileResult>;

export interface DetectInstallMethodOptions {
  env?: Record<string, string | undefined>;
  scriptPath?: string;
  existsSync?: (path: string) => boolean;
  readFileSync?: (path: string, encoding: BufferEncoding) => string;
}

export interface SystemUpdateServiceOptions {
  currentVersion?: string;
  registryUrl?: string;
  cacheTtlMs?: number;
  timeoutMs?: number;
  restartDelayMs?: number;
  fetchImpl?: typeof globalThis.fetch;
  execFileImpl?: ExecFileLike;
  installMethod?: InstallMethod;
  onRestart?: () => void | Promise<void>;
  now?: () => number;
}

export function isValidSemver(value: string): boolean {
  return STRICT_SEMVER_RE.test(value);
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(value: string): ParsedSemver {
  if (!isValidSemver(value)) {
    throw new LoredeskError("INVALID_INPUT", `Invalid semver string: '${value}'`);
  }
  const dashIndex = value.indexOf("-");
  const core = dashIndex === -1 ? value : value.slice(0, dashIndex);
  const pre = dashIndex === -1 ? "" : value.slice(dashIndex + 1);
  const [majorStr, minorStr, patchStr] = core.split(".");
  return {
    major: Number.parseInt(majorStr ?? "0", 10),
    minor: Number.parseInt(minorStr ?? "0", 10),
    patch: Number.parseInt(patchStr ?? "0", 10),
    prerelease: pre === "" ? [] : pre.split("."),
  };
}

/**
 * Pure SemVer 2.0.0 comparator (including prerelease identifiers).
 * Returns -1 if a < b, 0 if a === b, 1 if a > b.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  const aHasPre = pa.prerelease.length > 0;
  const bHasPre = pb.prerelease.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (!aHasPre && bHasPre) return 1;
  if (aHasPre && !bHasPre) return -1;

  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const idA = pa.prerelease[i];
    const idB = pb.prerelease[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;

    const aNum = /^\d+$/.test(idA);
    const bNum = /^\d+$/.test(idB);
    if (aNum && bNum) {
      const na = Number.parseInt(idA, 10);
      const nb = Number.parseInt(idB, 10);
      if (na !== nb) return na < nb ? -1 : 1;
    } else if (aNum && !bNum) {
      return -1;
    } else if (!aNum && bNum) {
      return 1;
    } else {
      return idA < idB ? -1 : 1;
    }
  }
  return 0;
}

function isTruthyEnv(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function isSourceCheckout(scriptPath: string, exists: (p: string) => boolean): boolean {
  const normalized = scriptPath.replace(/\\/g, "/");
  if (!normalized.includes("/packages/cli")) {
    return false;
  }
  let dir = dirname(resolve(scriptPath));
  for (let depth = 0; depth < 8; depth++) {
    const hasCli = exists(join(dir, "packages", "cli"));
    if (hasCli && (exists(join(dir, ".git")) || exists(join(dir, "pnpm-workspace.yaml")))) {
      return true;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

/**
 * Detects how the current Loredesk process was installed / launched.
 */
export function detectInstallMethod(opts: DetectInstallMethodOptions = {}): InstallMethod {
  const env = opts.env ?? (typeof process !== "undefined" ? process.env : {});
  const scriptPath =
    opts.scriptPath ?? (typeof process !== "undefined" ? (process.argv[1] ?? "") : "");
  const exists = opts.existsSync ?? nodeExistsSync;
  const readFile =
    opts.readFileSync ?? ((p: string, enc: BufferEncoding) => nodeReadFileSync(p, enc));

  const explicit = env.LOREDESK_INSTALL_METHOD?.trim().toLowerCase();
  if (isTruthyEnv(env.LOREDESK_MANAGED) || explicit === "managed") {
    return "managed";
  }
  if (explicit !== undefined && VALID_INSTALL_METHOD_SET.has(explicit)) {
    return explicit as InstallMethod;
  }

  // Docker / container detection
  if (isTruthyEnv(env.LOREDESK_DOCKER) || exists("/.dockerenv")) {
    return "docker";
  }
  try {
    if (exists("/proc/1/cgroup")) {
      const cgroup = readFile("/proc/1/cgroup", "utf8");
      if (/docker|kubepods|containerd/i.test(cgroup)) {
        return "docker";
      }
    }
  } catch {
    // Ignore unreadable /proc/1/cgroup on non-Linux hosts
  }

  // npx ephemeral execution detection
  if (
    scriptPath.includes("/_npx/") ||
    scriptPath.includes("\\_npx\\") ||
    env.npm_command?.trim().toLowerCase() === "exec"
  ) {
    return "npx";
  }

  // Source checkout detection
  if (scriptPath !== "" && isSourceCheckout(scriptPath, exists)) {
    return "source";
  }

  // pnpm global store detection
  const normalizedScript = scriptPath.replace(/\\/g, "/").toLowerCase();
  if (
    normalizedScript.includes("pnpm/global") ||
    normalizedScript.includes(".local/share/pnpm") ||
    normalizedScript.includes("pnpm-global")
  ) {
    return "pnpm-global";
  }

  return "npm-global";
}

/**
 * Returns the recommended manual upgrade command for a given install method.
 */
export function recommendedCommandFor(
  method: InstallMethod,
  targetVersion?: string | null,
): string | null {
  const ver =
    targetVersion !== undefined && targetVersion !== null && isValidSemver(targetVersion)
      ? targetVersion
      : "latest";
  switch (method) {
    case "npm-global":
      return `npm install -g loredesk@${ver}`;
    case "pnpm-global":
      return `pnpm add -g loredesk@${ver}`;
    case "npx":
      return "npx loredesk@latest";
    case "docker":
      return "docker pull ghcr.io/loredesk/loredesk:latest && docker compose up -d";
    case "source":
      return "git pull && pnpm install && pnpm build";
    case "managed":
      return null;
  }
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
): Promise<ExecFileResult> {
  // SECURITY: execFile without shell: true — zero shell interpolation/injection risk.
  return execFileAsync(file, [...args], {
    timeout: options.timeout ?? DEFAULT_UPGRADE_EXEC_TIMEOUT_MS,
    windowsHide: options.windowsHide ?? true,
    shell: false,
  }).then((res) => ({
    stdout: String(res.stdout ?? ""),
    stderr: String(res.stderr ?? ""),
  }));
}

function extractExecErrorMessage(error: unknown): { message: string; isEacces: boolean } {
  if (error instanceof Error) {
    const errWithMeta = error as Error & { code?: string | number; stderr?: string };
    const stderrText = typeof errWithMeta.stderr === "string" ? errWithMeta.stderr.trim() : "";
    const rawMessage = stderrText !== "" ? stderrText : error.message;
    const firstLine =
      rawMessage
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? error.message;
    const isEacces =
      errWithMeta.code === "EACCES" ||
      /EACCES|permission denied/i.test(rawMessage) ||
      /EACCES|permission denied/i.test(error.message);
    return { message: firstLine, isEacces };
  }
  const text = String(error);
  return { message: text, isEacces: /EACCES|permission denied/i.test(text) };
}

/**
 * Manages version checks against npmjs.org (with 6h in-memory cache) and
 * safe local self-upgrade execution via `execFile` (never `shell: true`).
 */
export class SystemUpdateService {
  readonly #currentVersion: string;
  readonly #registryUrl: string;
  readonly #cacheTtlMs: number;
  readonly #timeoutMs: number;
  readonly #restartDelayMs: number;
  readonly #fetchImpl: typeof globalThis.fetch;
  readonly #execFileImpl: ExecFileLike;
  readonly #installMethod: InstallMethod;
  readonly #onRestart: (() => void | Promise<void>) | undefined;
  readonly #now: () => number;

  #latestVersion: string | null = null;
  #checkedAt: string | null = null;
  #lastCheckedMs: number | null = null;
  #status: UpdateStatus = "idle";
  #error: string | null = null;
  #recommendedCommandOverride: string | null = null;
  #inFlightCheck: Promise<SystemUpdateInfo> | null = null;
  #activeJob: Promise<void> | null = null;

  constructor(options: SystemUpdateServiceOptions = {}) {
    this.#currentVersion = options.currentVersion ?? MCP_SERVER_VERSION;
    this.#registryUrl = options.registryUrl ?? DEFAULT_REGISTRY_URL;
    this.#cacheTtlMs = options.cacheTtlMs ?? DEFAULT_UPDATE_CACHE_TTL_MS;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_UPDATE_TIMEOUT_MS;
    this.#restartDelayMs = options.restartDelayMs ?? DEFAULT_RESTART_DELAY_MS;
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.#execFileImpl = options.execFileImpl ?? defaultExecFile;
    this.#installMethod = options.installMethod ?? detectInstallMethod();
    this.#onRestart = options.onRestart;
    this.#now = options.now ?? (() => Date.now());
  }

  get currentVersion(): string {
    return this.#currentVersion;
  }

  get installMethod(): InstallMethod {
    return this.#installMethod;
  }

  get canSelfUpgrade(): boolean {
    return this.#installMethod === "npm-global" || this.#installMethod === "pnpm-global";
  }

  #getStatus(): UpdateStatus {
    return this.#status;
  }

  #buildSnapshot(): SystemUpdateInfo {
    const latest = this.#latestVersion;
    const updateAvailable =
      latest !== null &&
      isValidSemver(latest) &&
      isValidSemver(this.#currentVersion) &&
      compareSemver(latest, this.#currentVersion) > 0;

    return {
      current_version: this.#currentVersion,
      latest_version: latest,
      update_available: updateAvailable,
      release_url:
        latest !== null ? `https://github.com/loredesk/loredesk/releases/tag/v${latest}` : null,
      install_method: this.#installMethod,
      can_self_upgrade: this.canSelfUpgrade,
      recommended_command:
        this.#recommendedCommandOverride ?? recommendedCommandFor(this.#installMethod, latest),
      status: this.#status,
      error: this.#error,
      checked_at: this.#checkedAt,
    };
  }

  /**
   * Returns current version, latest version (cached for 6h unless `refresh: true`),
   * install method, self-upgrade eligibility, and upgrade status.
   * Never throws on offline/timeout registry errors.
   */
  async getUpdateInfo(opts: { refresh?: boolean } = {}): Promise<SystemUpdateInfo> {
    if (this.#status === "upgrading" || this.#status === "restarting") {
      return this.#buildSnapshot();
    }

    if (!opts.refresh && this.#status === "failed") {
      return this.#buildSnapshot();
    }

    const nowMs = this.#now();
    const cacheFresh =
      !opts.refresh &&
      this.#lastCheckedMs !== null &&
      nowMs - this.#lastCheckedMs < this.#cacheTtlMs;

    if (cacheFresh) {
      return this.#buildSnapshot();
    }

    if (this.#inFlightCheck !== null) {
      return this.#inFlightCheck;
    }

    const checkPromise = this.#fetchUpdateInfo().finally(() => {
      if (this.#inFlightCheck === checkPromise) {
        this.#inFlightCheck = null;
      }
    });
    this.#inFlightCheck = checkPromise;
    return checkPromise;
  }

  async #fetchUpdateInfo(): Promise<SystemUpdateInfo> {
    this.#status = "checking";
    try {
      const res = await this.#fetchImpl(this.#registryUrl, {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      if (!res.ok) {
        this.#checkedAt = new Date(this.#now()).toISOString();
        if (this.#getStatus() === "checking") {
          this.#status = "idle";
        }
        this.#error = `npm registry returned HTTP ${res.status}. Try again later.`;
        return this.#buildSnapshot();
      }

      const payload = (await res.json()) as { version?: unknown };
      const rawVersion = typeof payload.version === "string" ? payload.version.trim() : "";
      if (!isValidSemver(rawVersion)) {
        this.#checkedAt = new Date(this.#now()).toISOString();
        if (this.#getStatus() === "checking") {
          this.#status = "idle";
        }
        this.#error = "npm registry returned an invalid semver version.";
        return this.#buildSnapshot();
      }

      const checkedMs = this.#now();
      this.#latestVersion = rawVersion;
      this.#lastCheckedMs = checkedMs;
      this.#checkedAt = new Date(checkedMs).toISOString();
      this.#error = null;
      this.#recommendedCommandOverride = null;
      if (this.#getStatus() === "checking") {
        this.#status = "idle";
      }
      return this.#buildSnapshot();
    } catch {
      this.#checkedAt = new Date(this.#now()).toISOString();
      if (this.#getStatus() === "checking") {
        this.#status = "idle";
      }
      this.#error = "Could not reach npm registry. Check your internet connection.";
      return this.#buildSnapshot();
    }
  }

  /**
   * Validates target semver and executes the package manager upgrade via `execFile`
   * (zero shell invocation). Throws `LoredeskError` for validation (400) or concurrent
   * upgrade conflicts (409).
   */
  async triggerUpgrade(
    opts: { targetVersion?: string; waitForCompletion?: boolean } = {},
  ): Promise<SystemUpgradeResponse> {
    if (!this.canSelfUpgrade) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Self-upgrade is disabled for install method '${this.#installMethod}'. Run the recommended command manually.`,
        {
          install_method: this.#installMethod,
          recommended_command: recommendedCommandFor(this.#installMethod, this.#latestVersion),
        },
      );
    }

    if (this.#status === "upgrading" || this.#status === "restarting") {
      throw new LoredeskError("CONFLICT", "An upgrade is already in progress");
    }

    let target: string;
    if (opts.targetVersion !== undefined) {
      target = opts.targetVersion.trim();
      if (!isValidSemver(target)) {
        throw new LoredeskError("INVALID_INPUT", "Invalid semver target version");
      }
    } else {
      if (this.#latestVersion === null) {
        await this.getUpdateInfo({ refresh: true });
        const statusAfterRefresh = this.#getStatus();
        if (statusAfterRefresh === "upgrading" || statusAfterRefresh === "restarting") {
          throw new LoredeskError("CONFLICT", "An upgrade is already in progress");
        }
      }
      if (this.#latestVersion === null) {
        throw new LoredeskError(
          "INVALID_INPUT",
          this.#error ?? "Could not determine latest version from npm registry",
        );
      }
      target = this.#latestVersion;
      if (!isValidSemver(target)) {
        throw new LoredeskError("INVALID_INPUT", "Invalid semver target version");
      }
    }

    if (!isValidSemver(this.#currentVersion) || compareSemver(target, this.#currentVersion) <= 0) {
      throw new LoredeskError("INVALID_INPUT", "Already running the latest or target version");
    }

    const bin = this.#installMethod === "pnpm-global" ? "pnpm" : "npm";
    const args =
      this.#installMethod === "pnpm-global"
        ? (["add", "-g", `loredesk@${target}`] as const)
        : (["install", "-g", `loredesk@${target}`] as const);

    this.#status = "upgrading";
    this.#error = null;
    this.#recommendedCommandOverride = null;

    const runJob = async (): Promise<void> => {
      try {
        await this.#execFileImpl(bin, args, {
          timeout: DEFAULT_UPGRADE_EXEC_TIMEOUT_MS,
          windowsHide: true,
        });
        this.#error = null;
        if (this.#onRestart !== undefined) {
          this.#status = "restarting";
          const onRestart = this.#onRestart;
          const timer = setTimeout(() => {
            void Promise.resolve(onRestart()).catch(() => {});
          }, this.#restartDelayMs);
          if (typeof timer.unref === "function") {
            timer.unref();
          }
        } else {
          this.#status = "succeeded";
        }
      } catch (err) {
        const { message, isEacces } = extractExecErrorMessage(err);
        this.#status = "failed";
        this.#error = message;
        if (isEacces) {
          this.#recommendedCommandOverride =
            this.#installMethod === "pnpm-global"
              ? `sudo pnpm add -g loredesk@${target}`
              : `sudo npm install -g loredesk@${target}`;
        }
        if (opts.waitForCompletion) {
          throw new LoredeskError("INVALID_INPUT", message, {
            ...(isEacces ? { code: "EACCES" } : {}),
            recommended_command:
              this.#recommendedCommandOverride ??
              recommendedCommandFor(this.#installMethod, target),
          });
        }
      } finally {
        this.#activeJob = null;
      }
    };

    const jobPromise = runJob();
    this.#activeJob = jobPromise;

    if (opts.waitForCompletion) {
      await jobPromise;
    } else {
      // Prevent unhandled rejection if caller doesn't await waitForActiveUpgrade
      void jobPromise.catch(() => {});
    }

    const currentStatus = this.#getStatus();
    return {
      ok: true,
      status: currentStatus === "restarting" ? "restarting" : "upgrading",
      from_version: this.#currentVersion,
      target_version: target,
      install_method: this.#installMethod,
    };
  }

  /** Awaits any in-flight background upgrade job (primarily for deterministic tests). */
  async waitForActiveUpgrade(): Promise<void> {
    if (this.#activeJob !== null) {
      await this.#activeJob;
    }
  }
}
