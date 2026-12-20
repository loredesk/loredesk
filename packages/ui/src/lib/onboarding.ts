import type { OrientOutput } from "./types.js";

export const ONBOARDING_DISMISSED_KEY = "loredesk.onboarding.dismissed";

export type ImportCommandVariantKey = "markdown" | "agents" | "github";

export interface ImportCommandVariant {
  key: ImportCommandVariantKey;
  label: string;
  command: string;
}

export const IMPORT_COMMAND_VARIANTS: readonly ImportCommandVariant[] = [
  {
    key: "markdown",
    label: "Markdown",
    command: "npx loredesk import --from markdown ./docs",
  },
  {
    key: "agents",
    label: "CLAUDE.md",
    command: "npx loredesk import --from agents-md",
  },
  {
    key: "github",
    label: "GitHub issues",
    command: "npx loredesk import --from github owner/repo",
  },
] as const;

export type OnboardingViewState = "empty" | "partial_no_docs" | "partial_no_agents" | "ready";

export interface ResolveOnboardingOptions {
  readOnly: boolean;
  dismissed: boolean;
}

export function resolveOnboardingViewState(
  orient: OrientOutput | null,
  options: ResolveOnboardingOptions,
): OnboardingViewState {
  if (options.readOnly || options.dismissed || !orient?.getting_started) {
    return "ready";
  }
  const { connected_agents, total_concepts } = orient.getting_started;
  if (connected_agents > 0 && total_concepts > 0) {
    return "ready";
  }
  if (connected_agents === 0 && total_concepts === 0) {
    return "empty";
  }
  if (connected_agents > 0 && total_concepts === 0) {
    return "partial_no_docs";
  }
  return "partial_no_agents";
}

export function readOnboardingDismissed(storage?: Pick<Storage, "getItem"> | null): boolean {
  try {
    const store =
      storage !== undefined ? storage : typeof window !== "undefined" ? window.localStorage : null;
    if (!store) return false;
    return store.getItem(ONBOARDING_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeOnboardingDismissed(
  dismissed: boolean,
  storage?: Pick<Storage, "setItem" | "removeItem"> | null,
): void {
  try {
    const store =
      storage !== undefined ? storage : typeof window !== "undefined" ? window.localStorage : null;
    if (!store) return;
    if (dismissed) {
      store.setItem(ONBOARDING_DISMISSED_KEY, "1");
    } else {
      store.removeItem(ONBOARDING_DISMISSED_KEY);
    }
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function"
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }

  if (typeof document === "undefined" || !document.body) {
    return false;
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  document.body.appendChild(textarea);
  try {
    textarea.select();
    if (typeof document.execCommand === "function") {
      return document.execCommand("copy");
    }
    return false;
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}
