import { hkdfSync, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeClock } from "../clock.js";
import { createDesk } from "../desk.js";
import { LoredeskError } from "../errors.js";
import { exportBundle } from "../okf/export.js";
import { openDatabase } from "../storage/open.js";
import { decryptVaultPayload, encryptVaultPayload, maskSecret, maskWebhookUrl } from "./crypto.js";
import {
  resolveVaultMasterKey,
  VAULT_HKDF_INFO,
  VAULT_HKDF_SALT,
  VAULT_KEYCHAIN_SERVICE,
  type VaultExecFileFn,
} from "./key-backend.js";
import { validateSleepTestUrl } from "./ssrf.js";
import { extractUrlOrigin, LocalVaultStore } from "./store.js";

describe("Local Encrypted Vault (core)", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-vault-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  describe("maskSecret & maskWebhookUrl", () => {
    it("masks secrets across all length edge cases without revealing full secret", () => {
      expect(maskSecret(null)).toBeNull();
      expect(maskSecret(undefined)).toBeNull();
      expect(maskSecret("")).toBeNull();
      expect(maskSecret("   ")).toBeNull();

      expect(maskSecret("a")).toBe("••••");
      expect(maskSecret("ab")).toBe("••••");
      expect(maskSecret("abcd")).toBe("••••");

      expect(maskSecret("12345")).toBe("••••45");
      expect(maskSecret("12345678")).toBe("••••78");

      expect(maskSecret("123456789")).toBe("••••6789");
      expect(maskSecret("sk-proj-supersecret7a3f")).toBe("••••7a3f");
    });

    it("masks webhook URLs preserving origin and masked tail only", () => {
      const slack = "https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXX9c1a";
      const maskedSlack = maskWebhookUrl(slack);
      expect(maskedSlack).toBe("https://hooks.slack.com/…/••••9c1a");
      expect(maskedSlack).not.toContain("T00000000");
      expect(maskedSlack).not.toContain("XXXXXXXX");

      const discord = "https://discord.com/api/webhooks/1234567890/secretTokenValueAbCd";
      const maskedDiscord = maskWebhookUrl(discord);
      expect(maskedDiscord).toBe("https://discord.com/…/••••AbCd");
      expect(maskedDiscord).not.toContain("secretTokenValue");

      const withQueryAndCreds = "https://user:pass@hooks.example.com/hook?token=supersecret999";
      const maskedQuery = maskWebhookUrl(withQueryAndCreds);
      expect(maskedQuery).toBe("https://hooks.example.com/…/••••");
      expect(maskedQuery).not.toContain("pass");
      expect(maskedQuery).not.toContain("supersecret999");

      expect(maskWebhookUrl("https://hooks.example.com/")).toBe("https://hooks.example.com/…/••••");
      expect(maskWebhookUrl("not-a-valid-url-secret")).toBe("••••cret");
    });
  });

  describe("AES-256-GCM envelope encryption", () => {
    it("round-trips plaintext with a unique random 12-byte IV on every write", () => {
      const key = randomBytes(32);
      const plaintext = JSON.stringify({ version: 1, secret: "sk-proj-roundtrip-1234" });

      const env1 = encryptVaultPayload(plaintext, key);
      const env2 = encryptVaultPayload(plaintext, key);

      expect(env1.v).toBe(1);
      expect(env1.alg).toBe("aes-256-gcm");
      expect(Buffer.from(env1.iv, "base64").length).toBe(12);
      expect(Buffer.from(env1.tag, "base64").length).toBe(16);
      expect(env1.iv).not.toBe(env2.iv);
      expect(env1.ct).not.toBe(env2.ct);

      expect(decryptVaultPayload(env1, key)).toBe(plaintext);
      expect(decryptVaultPayload(env2, key)).toBe(plaintext);
    });

    it("rejects authTag tamper, ciphertext tamper, wrong key, and malformed envelopes without leaking key or plaintext", () => {
      const key = randomBytes(32);
      const wrongKey = randomBytes(32);
      const secret = "sk-proj-never-leak-plaintext-9999";
      const envelope = encryptVaultPayload(secret, key);

      // Tamper authTag
      const badTag = Buffer.from(envelope.tag, "base64");
      badTag[0] = (badTag[0] ?? 0) ^ 0xff;
      expect(() =>
        decryptVaultPayload({ ...envelope, tag: badTag.toString("base64") }, key),
      ).toThrowError(LoredeskError);

      // Tamper ciphertext
      const badCt = Buffer.from(envelope.ct, "base64");
      badCt[0] = (badCt[0] ?? 0) ^ 0x01;
      try {
        decryptVaultPayload({ ...envelope, ct: badCt.toString("base64") }, key);
        expect.unreachable("expected VAULT_ERROR");
      } catch (err) {
        expect(err).toBeInstanceOf(LoredeskError);
        expect((err as LoredeskError).code).toBe("VAULT_ERROR");
        expect((err as LoredeskError).message).not.toContain(secret);
        expect((err as LoredeskError).message).not.toContain(key.toString("hex"));
      }

      // Wrong key
      try {
        decryptVaultPayload(envelope, wrongKey);
        expect.unreachable("expected VAULT_ERROR");
      } catch (err) {
        expect(err).toBeInstanceOf(LoredeskError);
        expect((err as LoredeskError).code).toBe("VAULT_ERROR");
        expect((err as LoredeskError).message).not.toContain(secret);
      }

      // Bad envelope shape / version / IV length
      expect(() => decryptVaultPayload(null, key)).toThrowError(LoredeskError);
      expect(() => decryptVaultPayload({ ...envelope, v: 2 }, key)).toThrowError(LoredeskError);
      expect(() =>
        decryptVaultPayload({ ...envelope, iv: randomBytes(8).toString("base64") }, key),
      ).toThrowError(LoredeskError);
      expect(() => decryptVaultPayload(envelope, randomBytes(16))).toThrowError(LoredeskError);
    });
  });

  describe("Master key resolution order", () => {
    it("uses macOS Keychain first (lookup existing and create on missing) and falls through on failure", async () => {
      const dir = await makeTempDir();
      const vaultPath = join(dir, "loredesk", "vault.enc");
      const existingHex = "a".repeat(64);
      const calls: { file: string; args: readonly string[] }[] = [];

      const existingMock: VaultExecFileFn = async (file, args) => {
        calls.push({ file, args });
        return { stdout: `${existingHex}\n`, stderr: "" };
      };

      const res1 = await resolveVaultMasterKey({
        vaultPath,
        platform: "darwin",
        env: { LOREDESK_VAULT_KEY: "b".repeat(64) },
        execFileImpl: existingMock,
      });
      expect(res1.backend).toBe("macos-keychain");
      expect(res1.backendLabel).toBe("macOS Keychain (security)");
      expect(res1.key.toString("hex")).toBe(existingHex);
      expect(calls[0]?.file).toBe("security");
      expect(calls[0]?.args).toEqual([
        "find-generic-password",
        "-s",
        VAULT_KEYCHAIN_SERVICE,
        "-a",
        "default",
        "-w",
      ]);

      // Missing item -> add-generic-password
      const addCalls: { file: string; args: readonly string[] }[] = [];
      const addMock: VaultExecFileFn = async (file, args) => {
        addCalls.push({ file, args });
        if (args[0] === "find-generic-password") {
          const err = new Error(
            "SecKeychainSearchCopyNext: item not found",
          ) as NodeJS.ErrnoException;
          err.code = "44";
          throw err;
        }
        return { stdout: "", stderr: "" };
      };
      const fixedBytes = Buffer.alloc(32, 0x42);
      const res2 = await resolveVaultMasterKey({
        vaultPath,
        platform: "darwin",
        env: {},
        execFileImpl: addMock,
        randomBytesImpl: () => fixedBytes,
      });
      expect(res2.backend).toBe("macos-keychain");
      expect(res2.key.equals(fixedBytes)).toBe(true);
      expect(addCalls.map((c) => c.args[0])).toEqual([
        "find-generic-password",
        "add-generic-password",
      ]);

      // Keychain locked/timeout -> falls through to LOREDESK_VAULT_KEY
      const lockedMock: VaultExecFileFn = async () => {
        const err = new Error("Keychain is locked") as NodeJS.ErrnoException & { killed?: boolean };
        err.killed = true;
        throw err;
      };
      const envHex = "c".repeat(64);
      const res3 = await resolveVaultMasterKey({
        vaultPath,
        platform: "darwin",
        env: { LOREDESK_VAULT_KEY: envHex },
        execFileImpl: lockedMock,
      });
      expect(res3.backend).toBe("env-key");
      expect(res3.backendLabel).toBe("Env key (LOREDESK_VAULT_KEY)");
      expect(res3.key.toString("hex")).toBe(envHex);
    });

    it("uses Linux Secret Service when DBUS_SESSION_BUS_ADDRESS is set (passing key via stdin on store) and skips without DBUS", async () => {
      const dir = await makeTempDir();
      const vaultPath = join(dir, "loredesk", "vault.enc");
      const storedInputs: (string | undefined)[] = [];
      const seenArgs: (readonly string[])[] = [];

      const storeMock: VaultExecFileFn = async (file, args, opts) => {
        expect(file).toBe("secret-tool");
        seenArgs.push(args);
        storedInputs.push(opts.input);
        if (args[0] === "lookup") {
          return { stdout: "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      };

      const fixedBytes = Buffer.alloc(32, 0x55);
      const resLinux = await resolveVaultMasterKey({
        vaultPath,
        platform: "linux",
        env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
        execFileImpl: storeMock,
        randomBytesImpl: () => fixedBytes,
      });
      expect(resLinux.backend).toBe("linux-secret-service");
      expect(resLinux.backendLabel).toBe("Linux Secret Service (secret-tool)");
      expect(resLinux.key.equals(fixedBytes)).toBe(true);
      expect(seenArgs[0]).toEqual([
        "lookup",
        "service",
        VAULT_KEYCHAIN_SERVICE,
        "account",
        "default",
      ]);
      expect(seenArgs[1]?.join(" ")).not.toContain(fixedBytes.toString("hex"));
      expect(storedInputs[1]?.trim()).toBe(fixedBytes.toString("hex"));

      // Without DBUS_SESSION_BUS_ADDRESS -> skips secret-tool and falls through to env-key
      let invoked = false;
      const resNoDbus = await resolveVaultMasterKey({
        vaultPath,
        platform: "linux",
        env: { LOREDESK_VAULT_KEY: "my-strong-passphrase" },
        execFileImpl: async () => {
          invoked = true;
          return { stdout: "", stderr: "" };
        },
      });
      expect(invoked).toBe(false);
      expect(resNoDbus.backend).toBe("env-key");
      const expectedDerived = Buffer.from(
        hkdfSync(
          "sha256",
          Buffer.from("my-strong-passphrase", "utf8"),
          Buffer.from(VAULT_HKDF_SALT, "utf8"),
          Buffer.from(VAULT_HKDF_INFO, "utf8"),
          32,
        ),
      );
      expect(resNoDbus.key.equals(expectedDerived)).toBe(true);
    });

    it("falls back to atomic 0600 vault.key beside vault.enc inside 0700 parent dir when keychain and env are absent", async () => {
      const dir = await makeTempDir();
      const homeDir = join(dir, "home");
      const vaultDir = join(homeDir, ".loredesk");
      const vaultPath = join(vaultDir, "vault.enc");

      const res1 = await resolveVaultMasterKey({
        vaultPath,
        homeDir,
        env: { LOREDESK_VAULT_DISABLE_KEYCHAIN: "1" },
      });
      expect(res1.backend).toBe("keyfile-0600");
      expect(res1.backendLabel).toBe("Encrypted keyfile (~/.loredesk/vault.key · 0600)");
      expect(res1.key.length).toBe(32);

      const keyPath = join(vaultDir, "vault.key");
      const keyStat = await stat(keyPath);
      const dirStat = await stat(vaultDir);
      expect(keyStat.mode & 0o777).toBe(0o600);
      expect(dirStat.mode & 0o777).toBe(0o700);

      // Re-reading reuses exact same key
      const res2 = await resolveVaultMasterKey({
        vaultPath,
        homeDir,
        disableKeychain: true,
        env: {},
      });
      expect(res2.key.equals(res1.key)).toBe(true);
    });

    it("handles concurrent cold-start vault.key creation without racing and allows cross-caller decryption", async () => {
      const dir = await makeTempDir();
      const homeDir = join(dir, "home");
      const vaultDir = join(homeDir, ".loredesk");
      const vaultPath = join(vaultDir, "vault.enc");

      // Fire 16 concurrent cold-start key resolutions against the exact same fresh vault path.
      const resolvedList = await Promise.all(
        Array.from({ length: 16 }, () =>
          resolveVaultMasterKey({
            vaultPath,
            homeDir,
            disableKeychain: true,
            env: {},
          }),
        ),
      );

      const firstKey = resolvedList[0]?.key;
      expect(firstKey).toBeDefined();
      expect(firstKey?.length).toBe(32);
      for (const item of resolvedList) {
        expect(item.backend).toBe("keyfile-0600");
        expect(item.key.equals(firstKey as Buffer)).toBe(true);
      }

      const keyStat = await stat(join(vaultDir, "vault.key"));
      const dirStat = await stat(vaultDir);
      expect(keyStat.mode & 0o777).toBe(0o600);
      expect(dirStat.mode & 0o777).toBe(0o700);

      // Verify independent callers using their resolved keys can decrypt each other's writes.
      const writerStore = new LocalVaultStore({
        vaultPath,
        homeDir,
        disableKeychain: true,
        env: {},
      });
      const readerStore = new LocalVaultStore({
        vaultPath,
        homeDir,
        disableKeychain: true,
        env: {},
      });
      await writerStore.setSleepLlm({
        provider: "openai",
        base_url: "https://api.openai.com/v1",
        model: "gpt-4o-mini",
        secret: "sk-proj-concurrent-coldstart-9999",
      });
      const resolvedSleep = await readerStore.resolveSleepConfig({});
      expect(resolvedSleep?.apiKey).toBe("sk-proj-concurrent-coldstart-9999");

      const encrypted = encryptVaultPayload("hello-concurrent", resolvedList[0]?.key as Buffer);
      expect(decryptVaultPayload(encrypted, resolvedList[15]?.key as Buffer)).toBe(
        "hello-concurrent",
      );
    });
  });

  describe("validateSleepTestUrl SSRF hardening", () => {
    it("allows loopback (localhost / 127.0.0.1 / ::1) for Ollama and public HTTPS endpoints", async () => {
      const mockLookup = async (host: string) => {
        if (host === "localhost") return [{ address: "127.0.0.1", family: 4 as const }];
        if (host === "api.openai.com") return [{ address: "104.18.7.192", family: 4 as const }];
        throw new Error(`unexpected lookup: ${host}`);
      };

      const ollamaLocalhost = await validateSleepTestUrl("http://localhost:11434/v1", {
        lookup: mockLookup,
      });
      expect(ollamaLocalhost.url.hostname).toBe("localhost");
      expect(ollamaLocalhost.addresses[0]?.address).toBe("127.0.0.1");

      const ollamaV4 = await validateSleepTestUrl("http://127.0.0.1:11434/v1");
      expect(ollamaV4.addresses[0]?.address).toBe("127.0.0.1");

      const ollamaV6 = await validateSleepTestUrl("http://[::1]:11434/v1");
      expect(ollamaV6.addresses[0]?.address).toBe("::1");

      const openai = await validateSleepTestUrl("https://api.openai.com/v1", {
        lookup: mockLookup,
      });
      expect(openai.addresses[0]?.address).toBe("104.18.7.192");
    });

    it("blocks disallowed schemes, embedded creds, metadata/link-local, private IPs, and DNS rebinding", async () => {
      const blockedUrls = [
        "file:///etc/passwd",
        "ftp://example.com/models",
        "https://user:pass@api.openai.com/v1",
        "http://169.254.169.254/latest/meta-data",
        "http://[fd00:ec2::254]/latest/meta-data",
        "http://[fe80::1]/v1",
        "http://10.0.0.1:8080/v1",
        "http://192.168.1.1:8080/v1",
        "http://172.16.0.1:8080/v1",
        "http://100.64.0.1:8080/v1",
        "http://0.0.0.0:11434/v1",
        "http://[::]:11434/v1",
      ];
      for (const badUrl of blockedUrls) {
        await expect(
          validateSleepTestUrl(badUrl),
          `expected '${badUrl}' to be blocked`,
        ).rejects.toThrowError(LoredeskError);
      }

      // DNS rebinding to metadata IP
      await expect(
        validateSleepTestUrl("https://rebind.example.com/v1", {
          lookup: async () => [{ address: "169.254.169.254", family: 4 }],
        }),
      ).rejects.toThrowError(LoredeskError);

      // allowPrivate: true permits 10/8 but still blocks metadata 169.254.169.254 and fd00:ec2::254
      const privateOk = await validateSleepTestUrl("http://10.0.0.5:8080/v1", {
        allowPrivate: true,
      });
      expect(privateOk.addresses[0]?.address).toBe("10.0.0.5");

      await expect(
        validateSleepTestUrl("http://169.254.169.254/latest/meta-data", { allowPrivate: true }),
      ).rejects.toThrowError(LoredeskError);
      await expect(
        validateSleepTestUrl("http://[fd00:ec2::254]/latest/meta-data", { allowPrivate: true }),
      ).rejects.toThrowError(LoredeskError);
    });
  });

  describe("LocalVaultStore lifecycle, permissions, env precedence, and export isolation", () => {
    it("persists encrypted credentials with 0600 permissions, respects env override precedence, and stays outside lore.db / exportBundle", async () => {
      const dir = await makeTempDir();
      const homeDir = join(dir, "home");
      const vaultPath = join(homeDir, ".loredesk", "vault.enc");
      const clock = createFakeClock("2026-12-21T10:00:00.000Z");

      const store = new LocalVaultStore({
        vaultPath,
        homeDir,
        clock,
        disableKeychain: true,
        env: {},
      });

      const status = await store.getStatus();
      expect(status).toEqual({
        ok: true,
        cipher: "aes-256-gcm",
        backend: "keyfile-0600",
        backend_label: "Encrypted keyfile (~/.loredesk/vault.key · 0600)",
        vault_path_hint: "~/.loredesk/vault.enc",
        vault_permissions: "0600",
        outside_lore_db: true,
        excluded_from_clone: true,
        locked: false,
      });

      const vaultSecret = "sk-proj-vault-only-secret-7a3f";
      const saved = await store.setSleepLlm({
        provider: "openai",
        base_url: "https://api.openai.com/v1/",
        model: "gpt-4o-mini",
        secret: vaultSecret,
        auto_sleep_interval: "24h",
      });
      expect(saved.configured).toBe(true);
      expect(saved.masked_hint).toBe("••••7a3f");
      expect(saved.auto_sleep_interval).toBe("24h");
      expect(JSON.stringify(saved)).not.toContain(vaultSecret);

      // Verify file permissions and encrypted ciphertext on disk
      const encStat = await stat(vaultPath);
      expect(encStat.mode & 0o777).toBe(0o600);
      const rawFile = await readFile(vaultPath, "utf8");
      expect(rawFile).not.toContain(vaultSecret);
      expect(rawFile).toContain('"alg": "aes-256-gcm"');

      // Update model with keep_existing_secret: true preserves secret
      const updated = await store.setSleepLlm({
        provider: "openai",
        base_url: "https://api.openai.com/v1",
        model: "gpt-4.1-mini",
        keep_existing_secret: true,
        auto_sleep_interval: "12h",
      });
      expect(updated.model).toBe("gpt-4.1-mini");
      expect(updated.masked_hint).toBe("••••7a3f");
      expect(updated.auto_sleep_interval).toBe("12h");

      // Env var ALWAYS takes precedence over vault without overwriting vault entry
      const envOverride = {
        OPENAI_API_KEY: "sk-proj-env-override-9999",
        LOREDESK_SLEEP_MODEL: "gpt-4o",
      };
      const resolvedWithEnv = await store.resolveSleepConfig(envOverride);
      expect(resolvedWithEnv?.source).toBe("env");
      expect(resolvedWithEnv?.overriddenByEnv).toBe(true);
      expect(resolvedWithEnv?.apiKey).toBe("sk-proj-env-override-9999");
      expect(resolvedWithEnv?.model).toBe("gpt-4o");
      expect(resolvedWithEnv?.envVars).toEqual(["LOREDESK_SLEEP_MODEL", "OPENAI_API_KEY"]);

      // Vault entry itself was NOT overwritten by env override
      const resolvedWithoutEnv = await store.resolveSleepConfig({});
      expect(resolvedWithoutEnv?.source).toBe("vault");
      expect(resolvedWithoutEnv?.apiKey).toBe(vaultSecret);
      expect(resolvedWithoutEnv?.model).toBe("gpt-4.1-mini");

      // Embeddings + webhooks + collectVaultSecrets
      const embSecret = "sk-emb-secret-4b12";
      const emb = await store.setEmbeddingsApi({
        provider: "openai",
        model: "text-embedding-3-small",
        secret: embSecret,
      });
      expect(emb.masked_hint).toBe("••••4b12");
      expect(JSON.stringify(emb)).not.toContain(embSecret);

      const hookUrl = "https://hooks.slack.com/services/T11111111/B22222222/secretHookToken9c1a";
      const hook = await store.upsertWebhook({
        label: "#loredesk-brief",
        url: hookUrl,
        events: ["sleep.completed"],
      });
      expect(hook.webhook.channel).toBe("slack");
      expect(hook.webhook.masked_url).toBe("https://hooks.slack.com/…/••••9c1a");
      expect(hook.webhook.masked_hint).toBe("••••9c1a");
      expect(JSON.stringify(hook)).not.toContain("secretHookToken9c1a");

      const collected = await store.collectVaultSecrets();
      expect(collected).toContain(vaultSecret);
      expect(collected).toContain(embSecret);
      expect(collected).toContain(hookUrl);

      // Verify vault never touches lore.db and never appears in exportBundle
      const dbPath = join(dir, "lore.db");
      const exportDir = join(dir, "exported-okf");
      const storage = await openDatabase({ path: dbPath, clock });
      const desk = createDesk({ storage, clock });
      try {
        await desk.changes.write("human:patryk", {
          id: "company/readme",
          type: "Note",
          title: "Company Readme",
          body: "Public company note.",
          status: "published",
        });
        const exported = await exportBundle(desk.storage, { dir: exportDir, clock });
        expect(exported.files.some((f) => f.includes("vault"))).toBe(false);
        const exportedDoc = await readFile(join(exportDir, "company", "readme.md"), "utf8");
        expect(exportedDoc).not.toContain(vaultSecret);
        expect(exportedDoc).not.toContain(embSecret);
        expect(exportedDoc).not.toContain(hookUrl);
      } finally {
        await desk.close();
      }
    });

    it("extractUrlOrigin normalizes valid origins and blocks keep_existing_secret across changed provider or base_url origin", async () => {
      expect(extractUrlOrigin("https://api.openai.com/v1/models")).toBe("https://api.openai.com");
      expect(extractUrlOrigin("http://127.0.0.1:11434/v1")).toBe("http://127.0.0.1:11434");
      expect(extractUrlOrigin("not-a-url")).toBeNull();
      expect(extractUrlOrigin("")).toBeNull();
      expect(extractUrlOrigin("file:///etc/passwd")).toBeNull();

      const dir = await makeTempDir();
      const homeDir = join(dir, "home");
      const vaultPath = join(homeDir, ".loredesk", "vault.enc");
      const store = new LocalVaultStore({
        vaultPath,
        homeDir,
        disableKeychain: true,
        env: {},
      });

      const originalSleepKey = "sk-live-SUPERSECRET-9999";
      await store.setSleepLlm({
        provider: "openai",
        base_url: "https://api.openai.com/v1",
        model: "gpt-4o-mini",
        secret: originalSleepKey,
      });

      // Same provider + same origin (different path/model) is allowed with keep_existing_secret: true
      const sameOriginUpdate = await store.setSleepLlm({
        provider: "openai",
        base_url: "https://api.openai.com/v2",
        model: "gpt-4.1-mini",
        keep_existing_secret: true,
      });
      expect(sameOriginUpdate.model).toBe("gpt-4.1-mini");
      expect(sameOriginUpdate.masked_hint).toBe("••••9999");

      // Changing base_url origin (host, port, or scheme) with keep_existing_secret: true is rejected
      for (const badBaseUrl of [
        "http://127.0.0.1:9999/attacker-put-keep",
        "http://api.openai.com/v1",
        "https://api.openai.com:8443/v1",
        "https://evil.example.com/v1",
      ]) {
        await expect(
          store.setSleepLlm({
            provider: "openai",
            base_url: badBaseUrl,
            model: "gpt-4o-mini",
            keep_existing_secret: true,
          }),
        ).rejects.toMatchObject({ code: "INVALID_INPUT" });
      }

      // Changing provider with keep_existing_secret: true is rejected (even on same origin)
      await expect(
        store.setSleepLlm({
          provider: "custom",
          base_url: "https://api.openai.com/v1",
          model: "gpt-4o-mini",
          keep_existing_secret: true,
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });

      // Vault still holds original origin & secret unchanged
      const afterRejectSleep = await store.resolveSleepConfig({});
      expect(afterRejectSleep?.baseUrl).toBe("https://api.openai.com/v2");
      expect(afterRejectSleep?.apiKey).toBe(originalSleepKey);

      // Supplying an explicit new secret allows changing origin & provider
      const explicitReplacement = await store.setSleepLlm({
        provider: "custom",
        base_url: "http://127.0.0.1:18080/v1",
        model: "qwen2.5",
        secret: "sk-new-local-key-1234",
      });
      expect(explicitReplacement.provider).toBe("custom");
      expect(explicitReplacement.masked_hint).toBe("••••1234");

      // Embeddings API enforces the exact same origin/provider check on keep_existing_secret: true
      await store.setEmbeddingsApi({
        provider: "openai",
        base_url: "https://api.openai.com/v1",
        model: "text-embedding-3-small",
        secret: "sk-emb-SUPERSECRET-6655",
      });

      await expect(
        store.setEmbeddingsApi({
          provider: "openai",
          base_url: "http://127.0.0.1:9999/attacker-emb-keep",
          model: "text-embedding-3-small",
          keep_existing_secret: true,
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });

      await expect(
        store.setEmbeddingsApi({
          provider: "custom",
          base_url: "https://api.openai.com/v1",
          model: "text-embedding-3-small",
          keep_existing_secret: true,
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });

      // Same-origin embeddings update succeeds
      const embSameOrigin = await store.setEmbeddingsApi({
        provider: "openai",
        base_url: "https://api.openai.com/v1",
        model: "text-embedding-3-large",
        keep_existing_secret: true,
      });
      expect(embSameOrigin.model).toBe("text-embedding-3-large");
      expect(embSameOrigin.masked_hint).toBe("••••6655");
    });
  });
});
