import type { GraphNode, GraphOutput } from "./types.js";

/** Clamps a salience value to `[0, 1]`, falling back to `0` for non-finite inputs. */
export function clampSalience(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

/** Formats a salience score as an integer percentage CSS width string (e.g. `"75%"`). */
export function formatSaliencePercent(value: number): string {
  return `${Math.round(clampSalience(value) * 100)}%`;
}

/** Formats a clamped salience score with two decimal places (e.g. `"0.75"`). */
export function formatSalienceValue(value: number): string {
  return clampSalience(value).toFixed(2);
}

/**
 * Returns `true` iff the concept page should show the salience bar:
 * the graph response explicitly reports `salience_ready === true` and the concept's graph node exists.
 */
export function shouldShowSalienceBar(
  graphData: Pick<Partial<GraphOutput>, "salience_ready"> | null | undefined,
  graphNode: Pick<GraphNode, "salience"> | null | undefined,
): boolean {
  return graphData?.salience_ready === true && graphNode !== null && graphNode !== undefined;
}
