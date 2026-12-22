export const DISMISS_KEY = "loredesk.oss.cloudBannerDismissed";
export const FIRST_SEEN_KEY = "loredesk.oss.firstSeenAt";
export const DELAY_MS = 3 * 24 * 60 * 60 * 1000;
export const MIN_OKF_PAGES = 5;
export const MIN_TASKS = 3;
export const OSS_CLOUD_URL = "https://loredesk.ai";

export interface BannerStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ShouldShowOssCloudBannerInput {
  allowLocalVault?: boolean | undefined;
  authMode: "local" | "token" | "public-read";
  readOnly?: boolean | undefined;
  okfPagesCount?: number | undefined;
  tasksCount?: number | undefined;
  storage?: BannerStorage | null | undefined;
  now?: number | undefined;
}

/**
 * Ensures `loredesk.oss.firstSeenAt` is recorded on first open of the local UI.
 * Returns the parsed finite timestamp in epoch ms, or `null` if missing/invalid/unavailable.
 */
export function ensureFirstSeen(
  storage: BannerStorage | null | undefined,
  now: number = Date.now(),
): number | null {
  if (!storage || !Number.isFinite(now)) {
    return null;
  }
  try {
    const raw = storage.getItem(FIRST_SEEN_KEY);
    if (raw === null || raw === undefined) {
      storage.setItem(FIRST_SEEN_KEY, String(now));
      return now;
    }
    const trimmed = raw.trim();
    if (trimmed === "") {
      return null;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Persists dismissal of the OSS Cloud banner, ignoring any storage errors.
 */
export function dismissOssCloudBanner(storage: BannerStorage | null | undefined): void {
  if (!storage) return;
  try {
    storage.setItem(DISMISS_KEY, "1");
  } catch {
    // Ignore storage errors when writing dismissal
  }
}

/**
 * Fail-closed gate for the local OSS sidebar banner. Returns `true` only when
 * all 5 conditions hold; any missing input, hosted mode, or storage error returns `false`.
 */
export function shouldShowOssCloudBanner(input: ShouldShowOssCloudBannerInput): boolean {
  if (input.allowLocalVault !== true) return false;
  if (input.authMode !== "local") return false;
  if (input.readOnly === true) return false;

  const storage = input.storage;
  if (!storage) return false;

  const now = input.now ?? Date.now();
  if (!Number.isFinite(now)) return false;

  try {
    if (storage.getItem(DISMISS_KEY) === "1") {
      return false;
    }
    const firstSeenAt = ensureFirstSeen(storage, now);
    if (firstSeenAt === null || !Number.isFinite(firstSeenAt)) {
      return false;
    }
    if (now - firstSeenAt < DELAY_MS) {
      return false;
    }
  } catch {
    return false;
  }

  const hasEnoughPages =
    typeof input.okfPagesCount === "number" &&
    Number.isFinite(input.okfPagesCount) &&
    input.okfPagesCount >= MIN_OKF_PAGES;
  const hasEnoughTasks =
    typeof input.tasksCount === "number" &&
    Number.isFinite(input.tasksCount) &&
    input.tasksCount >= MIN_TASKS;

  return hasEnoughPages || hasEnoughTasks;
}
