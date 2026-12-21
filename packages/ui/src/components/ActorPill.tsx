import { type ActorKind, classifyActor } from "../lib/diff.js";

export interface ActorPillProps {
  actor?: string | undefined;
  class?: string | undefined;
}

function ActorKindIcon({ kind }: { kind: ActorKind }) {
  if (kind === "agent") {
    return (
      <svg
        width="12"
        height="12"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <rect x="2.8" y="4.4" width="10.4" height="8.4" rx="2" />
        <path d="M8 2.2v2.2M6 8.4h.01M10 8.4h.01M6.2 10.6h3.6" />
      </svg>
    );
  }
  if (kind === "human") {
    return (
      <svg
        width="12"
        height="12"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <circle cx="8" cy="5.2" r="2.6" />
        <path d="M3.2 13.4a4.8 4.8 0 0 1 9.6 0" />
      </svg>
    );
  }
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="4.8" />
      <path d="M8 5.6v2.6l1.7 1.1" />
    </svg>
  );
}

export function ActorPill({ actor, class: extraClass }: ActorPillProps) {
  const kind = classifyActor(actor);
  const label = actor?.trim() || "system";
  const cls = `actor-pill actor-pill-${kind}${extraClass ? ` ${extraClass}` : ""}`;
  return (
    <span class={cls} data-actor-kind={kind}>
      <ActorKindIcon kind={kind} />
      <span>{label}</span>
    </span>
  );
}
