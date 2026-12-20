export function LoredeskLogo({
  size = 28,
  variant = "ink",
}: {
  size?: number;
  variant?: "ink" | "indigo";
}) {
  const tileFill = variant === "indigo" ? "#5B5BD6" : "#16161D";
  const trailStroke = variant === "indigo" ? "#FFFFFF" : "#A9A8FF";
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 48 48"
      width={size}
      height={size}
      role="img"
      aria-label="Loredesk"
      style={{ flexShrink: 0, display: "block" }}
    >
      <rect width="48" height="48" rx="12" fill={tileFill} />
      <path
        d="M19.0 35.0 Q30 34 38 24"
        fill="none"
        stroke={trailStroke}
        strokeOpacity="0.45"
        strokeWidth="2.4"
        strokeLinecap="round"
        transform="rotate(0.0 19.0 35.0)"
      />
      <path
        d="M19.0 35.0 Q29.5 31.5 38 20"
        fill="none"
        stroke={trailStroke}
        strokeOpacity="0.65"
        strokeWidth="2.4"
        strokeLinecap="round"
        transform="rotate(0.0 19.0 35.0)"
      />
      <path
        d="M19.0 35.0 Q29 29 37.5 16"
        fill="none"
        stroke={trailStroke}
        strokeOpacity="0.85"
        strokeWidth="2.5"
        strokeLinecap="round"
        transform="rotate(0.0 19.0 35.0)"
      />
      <path
        d="M19.0 35.0 Q14.5 29.5 11.5 23.5"
        fill="none"
        stroke={trailStroke}
        strokeOpacity="0.7"
        strokeWidth="2.4"
        strokeLinecap="round"
        transform="rotate(0.0 19.0 35.0)"
      />
      <path
        d="M19.0 35.0 Q12.5 31 10 25.5"
        fill="none"
        stroke="#FFFFFF"
        strokeWidth="3.6"
        strokeLinecap="round"
      />
      <path
        d="M19.0 35.0 Q28 26.5 36.5 12.5"
        fill="none"
        stroke="#FFFFFF"
        strokeWidth="3.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

interface IconProps {
  size?: number;
  class?: string;
}

export function IconSearch({ size = 14, class: cls }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
      class={cls}
      aria-hidden="true"
    >
      <circle cx="7" cy="7" r="4.8" />
      <path d="M10.7 10.7L14 14" />
    </svg>
  );
}

export function IconInbox({ size = 16, class: cls }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
      class={cls}
      aria-hidden="true"
    >
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <path d="M2 9.5h3.5l1.2 1.8h2.6l1.2-1.8H14" />
    </svg>
  );
}

export function IconKnowledge({ size = 16, class: cls }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
      class={cls}
      aria-hidden="true"
    >
      <path d="M4 2.2h6.5L13 4.7v9.1a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1z" />
      <path d="M5.5 6.6h5M5.5 9.1h5M5.5 11.6h3" />
    </svg>
  );
}

export function IconGraph({ size = 16, class: cls }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
      class={cls}
      aria-hidden="true"
    >
      <circle cx="3.8" cy="4" r="2" />
      <circle cx="12.2" cy="4" r="2" />
      <circle cx="8" cy="12.2" r="2" />
      <path d="M5.8 4h4.4M4.8 5.7L7 10.5M11.2 5.7L9 10.5" />
    </svg>
  );
}

export function IconProjects({ size = 16, class: cls }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
      class={cls}
      aria-hidden="true"
    >
      <rect x="2.1" y="2.1" width="4.8" height="4.8" rx="1.1" />
      <rect x="9.1" y="2.1" width="4.8" height="4.8" rx="1.1" />
      <rect x="2.1" y="9.1" width="4.8" height="4.8" rx="1.1" />
      <rect x="9.1" y="9.1" width="4.8" height="4.8" rx="1.1" />
    </svg>
  );
}

export function IconHistory({ size = 16, class: cls }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
      class={cls}
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="5.8" />
      <path d="M8 4.8V8l2.2 1.6" />
    </svg>
  );
}

export function IconClockAlert({ size = 15, class: cls }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
      class={cls}
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="5.8" />
      <path d="M8 4.8V8.2l2 1.3" />
    </svg>
  );
}

export function IconSun({ size = 14, class: cls }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
      class={cls}
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="3" />
      <path d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M12.4 3.6l-1 1M4.6 11.4l-1 1" />
    </svg>
  );
}

export function IconMoon({ size = 16, class: cls }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
      class={cls}
      aria-hidden="true"
    >
      <path d="M13.2 10.2A5.5 5.5 0 0 1 5.8 2.8a5.5 5.5 0 1 0 7.4 7.4Z" />
    </svg>
  );
}

export function IconChevron({
  size = 13,
  open = true,
  class: cls,
}: IconProps & { open?: boolean }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
      class={cls}
      style={{
        transform: open ? "rotate(0deg)" : "rotate(-90deg)",
        transition: "transform var(--motion-fast, 150ms ease-out)",
      }}
      aria-hidden="true"
    >
      <path d="M4.2 6.2L8 10l3.8-3.8" />
    </svg>
  );
}

export function IconPlay({ size = 12, class: cls }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="currentColor"
      class={cls}
      aria-hidden="true"
    >
      <path d="M4.5 3.2l8.5 4.8-8.5 4.8V3.2z" />
    </svg>
  );
}

export function IconPause({ size = 12, class: cls }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="currentColor"
      class={cls}
      aria-hidden="true"
    >
      <rect x="4" y="3" width="3" height="10" rx="0.8" />
      <rect x="9.5" y="3" width="3" height="10" rx="0.8" />
    </svg>
  );
}

export function IconCheckCircle({ size = 15, class: cls }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} fill="none" class={cls} aria-hidden="true">
      <circle cx="8" cy="8" r="6.5" fill="var(--status-done)" />
      <path
        d="M5.2 8.2l1.9 1.9 3.7-4"
        stroke="var(--on-accent)"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  );
}

export function IconClaimedRing({ size = 15, class: cls }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} fill="none" class={cls} aria-hidden="true">
      <circle cx="8" cy="8" r="5.8" stroke="var(--status-claimed)" stroke-width="1.5" />
      <circle cx="8" cy="8" r="2.4" fill="var(--status-claimed)" />
    </svg>
  );
}

export function IconReadyRing({ size = 15, class: cls }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} fill="none" class={cls} aria-hidden="true">
      <circle cx="8" cy="8" r="5.8" stroke="var(--status-ready)" stroke-width="1.5" />
    </svg>
  );
}

export function IconWaitingRing({ size = 15, class: cls }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} fill="none" class={cls} aria-hidden="true">
      <circle
        cx="8"
        cy="8"
        r="5.8"
        stroke="var(--text-muted)"
        stroke-width="1.5"
        stroke-dasharray="2.6 2.6"
      />
    </svg>
  );
}

export function IconBlockedDot({ size = 15, class: cls }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} fill="none" class={cls} aria-hidden="true">
      <circle cx="8" cy="8" r="6.5" fill="var(--status-blocked)" />
      <rect x="5.8" y="5.5" width="1.6" height="5" rx="0.6" fill="var(--on-accent)" />
      <rect x="8.6" y="5.5" width="1.6" height="5" rx="0.6" fill="var(--on-accent)" />
    </svg>
  );
}

export function IconCancelledRing({ size = 15, class: cls }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} fill="none" class={cls} aria-hidden="true">
      <circle cx="8" cy="8" r="5.8" stroke="var(--text-muted)" stroke-width="1.5" />
      <path d="M5.5 5.5l5 5" stroke="var(--text-muted)" stroke-width="1.5" stroke-linecap="round" />
    </svg>
  );
}

export function IconLock({ size = 14, class: cls }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
      class={cls}
      aria-hidden="true"
    >
      <rect x="3" y="7.2" width="10" height="6.8" rx="1.6" />
      <path d="M5.2 7.2V5a2.8 2.8 0 0 1 5.6 0v2.2" />
    </svg>
  );
}

export function IconLogOut({ size = 13, class: cls }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
      class={cls}
      aria-hidden="true"
    >
      <path d="M6.2 2.5H3.8a1.3 1.3 0 0 0-1.3 1.3v8.4a1.3 1.3 0 0 0 1.3 1.3h2.4" />
      <path d="M10.4 11.2L13.6 8l-3.2-3.2" />
      <path d="M13.4 8H6.2" />
    </svg>
  );
}

export function IconMenu({ size = 16, class: cls }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      class={cls}
      aria-hidden="true"
    >
      <path d="M2.5 4.25h11M2.5 8h11M2.5 11.75h11" />
    </svg>
  );
}

export function IconClose({ size = 16, class: cls }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      class={cls}
      aria-hidden="true"
    >
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

export function IconChevronsVertical({
  size = 16,
  collapsed = false,
  class: cls,
}: IconProps & { collapsed?: boolean }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
      class={cls}
      aria-hidden="true"
    >
      {collapsed ? (
        <path d="M5 6.5L8 3.5l3 3M5 9.5L8 12.5l3-3" />
      ) : (
        <path d="M5 3.8L8 6.8l3-3M5 12.2L8 9.2l3 3" />
      )}
    </svg>
  );
}

export function IconCheck({ size = 16, class: cls }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
      class={cls}
      aria-hidden="true"
    >
      <path d="M3 8.5l3 3 7-7" />
    </svg>
  );
}
