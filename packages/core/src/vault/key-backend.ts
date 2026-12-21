import { execFile } from "node:child_process";
import { hkdfSync, randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { LoredeskError } from "../errors.js";
import { VAULT_MASTER_KEY_BYTES } from "./crypto.js";

export const VAULT_KEYCHAIN_SERVICE = "loredesk.vault.master";
export const VAULT_KEYCHAIN_DEFAULT_ACCOUNT = "default";
export const VAULT_KEYCHAIN_TIMEOUT_MS = 2500;
export const VAULT_HKDF_SALT = "loredesk-vault-v1";
export const VAULT_HKDF_INFO = "master-key";

export const VAULT_KEY_BACKENDS = [
  "macos-keychain",
  "linux-secret-service",
  "env-key",
  "keyfile-0600",
] as const;

export type VaultKeyBackendKind = (typeof VAULT_KEY_BACKENDS)[number];

export interface VaultExecFileOptions {
  timeout?: number;
  windowsHide?: boolean;
  input?: string;
}

export interface VaultExecFileResult {
  stdout: string;
  stderr: string;
}

export type VaultExecFileFn = (
  file: string,
  args: readonly string[],
  options: VaultExecFileOptions,
) => Promise<VaultExecFileResult>;

export interface ResolvedMasterKey {
  key: Buffer;
  backend: VaultKeyBackendKind;
  backendLabel: string;
  keyfilePath?: string;
}

export interface ResolveMasterKeyOptions {
  vaultPath: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  account?: string;
  disableKeychain?: boolean;
  execFileImpl?: VaultExecFileFn;
  randomBytesImpl?: (size: number) => Buffer;
  homeDir?: string;
}

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

/**
 * Formats a local file path for display hints by replacing the user's home directory with `~`.
 */
export function formatVaultPathHint(filePath: string, homeDir: string = homedir()): string {
  const resolvedPath = resolve(filePath);
  const resolvedHome = resolve(homeDir);
  if (resolvedPath === resolvedHome) return "~";
  const prefix = resolvedHome.endsWith("/") ? resolvedHome : `${resolvedHome}/`;
  if (resolvedPath.startsWith(prefix)) {
    return `~/${resolvedPath.slice(prefix.length)}`;
  }
  return resolvedPath;
}

/**
 * Parses a raw secret string into a 32-byte master key:
 * - 64-character hex string -> decoded directly as 32 bytes
 * - any other non-empty passphrase -> derived via HKDF-SHA256
 */
export function deriveMasterKeyFromRaw(raw: string): Buffer {
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new LoredeskError("VAULT_ERROR", "Master key material must not be empty");
  }
  if (HEX_64_RE.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  const derived = hkdfSync(
    "sha256",
    Buffer.from(trimmed, "utf8"),
    Buffer.from(VAULT_HKDF_SALT, "utf8"),
    Buffer.from(VAULT_HKDF_INFO, "utf8"),
    VAULT_MASTER_KEY_BYTES,
  );
  return Buffer.from(derived);
}

/**
 * Default non-interactive subprocess runner for OS keychain CLIs (`security` / `secret-tool`).
 * Always uses `shell: false` and `windowsHide: true` with a strict timeout.
 */
export const defaultVaultExecFile: VaultExecFileFn = (file, args, options) =>
  new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      file,
      [...args],
      {
        shell: false,
        timeout: options.timeout ?? VAULT_KEYCHAIN_TIMEOUT_MS,
        windowsHide: options.windowsHide ?? true,
        encoding: "utf8",
        maxBuffer: 64 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          rejectPromise(error);
          return;
        }
        resolvePromise({
          stdout: typeof stdout === "string" ? stdout : String(stdout),
          stderr: typeof stderr === "string" ? stderr : String(stderr),
        });
      },
    );
    if (options.input !== undefined && child.stdin !== null) {
      child.stdin.on("error", () => {
        // Ignore EPIPE when the child exits before reading stdin.
      });
      child.stdin.end(options.input, "utf8");
    }
  });

function isHardExecFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const err = error as { code?: unknown; killed?: unknown; signal?: unknown };
  if (err.code === "ENOENT" || err.code === "EACCES" || err.code === "ETIMEDOUT") {
    return true;
  }
  if (err.killed === true || err.signal === "SIGTERM" || err.signal === "SIGKILL") {
    return true;
  }
  return false;
}

async function tryMacOsKeychain(
  execFileImpl: VaultExecFileFn,
  account: string,
  randomBytesImpl: (size: number) => Buffer,
): Promise<ResolvedMasterKey | null> {
  const execOpts: VaultExecFileOptions = {
    timeout: VAULT_KEYCHAIN_TIMEOUT_MS,
    windowsHide: true,
  };
  try {
    const found = await execFileImpl(
      "security",
      ["find-generic-password", "-s", VAULT_KEYCHAIN_SERVICE, "-a", account, "-w"],
      execOpts,
    );
    const trimmed = found.stdout.trim();
    if (trimmed !== "") {
      return {
        key: deriveMasterKeyFromRaw(trimmed),
        backend: "macos-keychain",
        backendLabel: "macOS Keychain (security)",
      };
    }
  } catch (error) {
    if (isHardExecFailure(error)) {
      return null;
    }
  }

  // Missing item: attempt non-interactive creation in macOS Keychain.
  const freshKey = randomBytesImpl(VAULT_MASTER_KEY_BYTES);
  const freshHex = freshKey.toString("hex");
  try {
    await execFileImpl(
      "security",
      ["add-generic-password", "-U", "-s", VAULT_KEYCHAIN_SERVICE, "-a", account, "-w", freshHex],
      execOpts,
    );
    return {
      key: freshKey,
      backend: "macos-keychain",
      backendLabel: "macOS Keychain (security)",
    };
  } catch {
    return null;
  }
}

async function tryLinuxSecretService(
  execFileImpl: VaultExecFileFn,
  account: string,
  randomBytesImpl: (size: number) => Buffer,
): Promise<ResolvedMasterKey | null> {
  const execOpts: VaultExecFileOptions = {
    timeout: VAULT_KEYCHAIN_TIMEOUT_MS,
    windowsHide: true,
  };
  try {
    const found = await execFileImpl(
      "secret-tool",
      ["lookup", "service", VAULT_KEYCHAIN_SERVICE, "account", account],
      execOpts,
    );
    const trimmed = found.stdout.trim();
    if (trimmed !== "") {
      return {
        key: deriveMasterKeyFromRaw(trimmed),
        backend: "linux-secret-service",
        backendLabel: "Linux Secret Service (secret-tool)",
      };
    }
  } catch (error) {
    if (isHardExecFailure(error)) {
      return null;
    }
  }

  // Missing item: attempt storing via stdin (never on command line args).
  const freshKey = randomBytesImpl(VAULT_MASTER_KEY_BYTES);
  const freshHex = freshKey.toString("hex");
  try {
    await execFileImpl(
      "secret-tool",
      [
        "store",
        "--label=Loredesk Local Vault Master Key",
        "service",
        VAULT_KEYCHAIN_SERVICE,
        "account",
        account,
      ],
      {
        ...execOpts,
        input: `${freshHex}\n`,
      },
    );
    return {
      key: freshKey,
      backend: "linux-secret-service",
      backendLabel: "Linux Secret Service (secret-tool)",
    };
  } catch {
    return null;
  }
}

/**
 * Ensures the parent directory exists with owner-only `0700` permissions when it is
 * not a shared system root directory (`/`, `os.tmpdir()`, or `os.homedir()`).
 */
export async function ensureVaultParentDir(
  filePath: string,
  homeDir: string = homedir(),
): Promise<string> {
  const parentDir = dirname(resolve(filePath));
  await mkdir(parentDir, { recursive: true, mode: 0o700 });
  const protectedDirs = new Set([
    resolve("/"),
    resolve(tmpdir()),
    resolve(homeDir),
    "/tmp",
    "/var/tmp",
  ]);
  if (!protectedDirs.has(parentDir)) {
    try {
      await chmod(parentDir, 0o700);
    } catch {
      // Best-effort on filesystems without POSIX permissions.
    }
  }
  return parentDir;
}

/**
 * Atomically writes a secret file with `0600` permissions (temp file + fsync + rename + chmod).
 */
export async function atomicWriteOwnerOnlyFile(
  targetPath: string,
  content: string,
  homeDir: string = homedir(),
): Promise<void> {
  const resolvedTarget = resolve(targetPath);
  const parentDir = await ensureVaultParentDir(resolvedTarget, homeDir);
  const tmpName = `.vault-tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
  const tmpPath = join(parentDir, tmpName);

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tmpPath, "wx", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;

    await chmod(tmpPath, 0o600);
    await rename(tmpPath, resolvedTarget);
    await chmod(resolvedTarget, 0o600);
  } catch (error) {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    try {
      await unlink(tmpPath);
    } catch {
      // Ignore cleanup errors if temp file was already moved or never created.
    }
    if (error instanceof LoredeskError) throw error;
    throw new LoredeskError("VAULT_ERROR", "Failed to write local vault file atomically");
  }
}

const KEYFILE_READ_RETRY_ATTEMPTS = 10;
const KEYFILE_READ_RETRY_DELAY_MS = 10;

async function readExistingKeyfile(
  keyfilePath: string,
  backendLabel: string,
): Promise<ResolvedMasterKey | null> {
  for (let attempt = 0; attempt < KEYFILE_READ_RETRY_ATTEMPTS; attempt += 1) {
    let raw: string;
    try {
      raw = (await readFile(keyfilePath, "utf8")).trim();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        return null;
      }
      throw new LoredeskError("VAULT_ERROR", "Failed to read local vault keyfile");
    }

    if (HEX_64_RE.test(raw)) {
      return {
        key: Buffer.from(raw, "hex"),
        backend: "keyfile-0600",
        backendLabel,
        keyfilePath,
      };
    }

    // Retry briefly if a concurrent cold-start creator just won open(..., "wx") and is flushing bytes.
    if (raw.length < 64 && attempt + 1 < KEYFILE_READ_RETRY_ATTEMPTS) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, KEYFILE_READ_RETRY_DELAY_MS));
      continue;
    }

    throw new LoredeskError("VAULT_ERROR", "Local vault keyfile is corrupted");
  }
  throw new LoredeskError("VAULT_ERROR", "Local vault keyfile is corrupted");
}

async function resolveOrCreateKeyfile(
  vaultPath: string,
  randomBytesImpl: (size: number) => Buffer,
  homeDir: string,
): Promise<ResolvedMasterKey> {
  const resolvedVaultPath = resolve(vaultPath);
  const keyfilePath = join(dirname(resolvedVaultPath), "vault.key");
  const hint = formatVaultPathHint(keyfilePath, homeDir);
  const backendLabel = `Encrypted keyfile (${hint} · 0600)`;

  const existing = await readExistingKeyfile(keyfilePath, backendLabel);
  if (existing !== null) {
    return existing;
  }

  await ensureVaultParentDir(keyfilePath, homeDir);
  const freshKey = randomBytesImpl(VAULT_MASTER_KEY_BYTES);
  const freshHex = freshKey.toString("hex");

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let createdByUs = false;
  try {
    handle = await open(keyfilePath, "wx", 0o600);
    createdByUs = true;
    await handle.writeFile(`${freshHex}\n`, "utf8");
    await handle.sync();
    await chmod(keyfilePath, 0o600);
    await handle.close();
    handle = undefined;
    return {
      key: freshKey,
      backend: "keyfile-0600",
      backendLabel,
      keyfilePath,
    };
  } catch (error) {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "EEXIST") {
      const winner = await readExistingKeyfile(keyfilePath, backendLabel);
      if (winner !== null) {
        return winner;
      }
      throw new LoredeskError("VAULT_ERROR", "Local vault keyfile disappeared during creation");
    }
    if (createdByUs) {
      try {
        await unlink(keyfilePath);
      } catch {
        // Ignore cleanup errors on partial creation failure.
      }
    }
    if (error instanceof LoredeskError) throw error;
    throw new LoredeskError("VAULT_ERROR", "Failed to create local vault keyfile");
  }
}

/**
 * Resolves the 32-byte local vault master key in strict priority order:
 * 1. OS Keychain (macOS `security` or Linux `secret-tool` when DBUS session is present),
 *    unless disabled via `LOREDESK_VAULT_DISABLE_KEYCHAIN=1` or `options.disableKeychain`.
 * 2. `LOREDESK_VAULT_KEY` environment variable (64-char hex or HKDF-SHA256 derived).
 * 3. Owner-only (`0600`) local keyfile `vault.key` beside `vault.enc`.
 */
export async function resolveVaultMasterKey(
  options: ResolveMasterKeyOptions,
): Promise<ResolvedMasterKey> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const account = options.account ?? VAULT_KEYCHAIN_DEFAULT_ACCOUNT;
  const execFileImpl = options.execFileImpl ?? defaultVaultExecFile;
  const randomBytesImpl = options.randomBytesImpl ?? randomBytes;
  const homeDir = options.homeDir ?? homedir();
  const disableKeychain =
    options.disableKeychain === true || env.LOREDESK_VAULT_DISABLE_KEYCHAIN === "1";

  // 1. OS Keychain
  if (!disableKeychain) {
    if (platform === "darwin") {
      const macKey = await tryMacOsKeychain(execFileImpl, account, randomBytesImpl);
      if (macKey !== null) return macKey;
    } else if (platform === "linux" && env.DBUS_SESSION_BUS_ADDRESS?.trim()) {
      const linuxKey = await tryLinuxSecretService(execFileImpl, account, randomBytesImpl);
      if (linuxKey !== null) return linuxKey;
    }
  }

  // 2. LOREDESK_VAULT_KEY environment variable
  const envKeyRaw = env.LOREDESK_VAULT_KEY?.trim();
  if (envKeyRaw !== undefined && envKeyRaw !== "") {
    return {
      key: deriveMasterKeyFromRaw(envKeyRaw),
      backend: "env-key",
      backendLabel: "Env key (LOREDESK_VAULT_KEY)",
    };
  }

  // 3. Local keyfile fallback (0600) beside vault.enc
  return resolveOrCreateKeyfile(options.vaultPath, randomBytesImpl, homeDir);
}
