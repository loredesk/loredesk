/**
 * Builds a clickable Web UI URL for a task (`/tasks?selected=<encoded-id>`).
 * Returns `undefined` when `uiBaseUrl` is undefined or blank so callers never
 * fabricate an unreachable URL.
 */
export function buildTaskUiUrl(uiBaseUrl: string | undefined, taskId: string): string | undefined {
  const trimmed = uiBaseUrl?.trim();
  if (!trimmed) return undefined;
  const base = trimmed.replace(/\/+$/, "");
  if (!base) return undefined;
  return `${base}/tasks?selected=${encodeURIComponent(taskId)}`;
}
