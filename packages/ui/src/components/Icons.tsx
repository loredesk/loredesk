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
  strokeWidth?: number;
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

export function IconProjects({ size = 16, class: cls, strokeWidth = 1.4 }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width={strokeWidth}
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

export function IconAgents({ size = 16, class: cls }: IconProps) {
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
      <rect x="2.5" y="4.5" width="11" height="8" rx="2" />
      <path d="M8 2.2v2.3" />
      <circle cx="6" cy="8.5" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="10" cy="8.5" r="0.9" fill="currentColor" stroke="none" />
      <path d="M6.2 10.8h3.6" />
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

export function IconSettings({ size = 14, class: cls }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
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
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

export function IconRefresh({ size = 14, class: cls }: IconProps) {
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
      <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7" />
      <path d="M13.5 2.5v2.8h-2.8" />
    </svg>
  );
}

export function IconCopy({ size = 14, class: cls }: IconProps) {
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
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.4" />
      <path d="M10.5 5.5V3.9A1.4 1.4 0 0 0 9.1 2.5H3.9A1.4 1.4 0 0 0 2.5 3.9v5.2a1.4 1.4 0 0 0 1.4 1.4h1.6" />
    </svg>
  );
}

export function IconExternalLink({ size = 14, class: cls }: IconProps) {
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
      <path d="M9.5 2.5h4v4" />
      <path d="M7.5 8.5l6-6" />
      <path d="M12.5 9.5v3a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1h3" />
    </svg>
  );
}

export function IconArrowUp({ size = 14, class: cls }: IconProps) {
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
      <path d="M8 13V3" />
      <path d="M3.8 7.2L8 3l4.2 4.2" />
    </svg>
  );
}

export function IconDownload({ size = 14, class: cls }: IconProps) {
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
      <path d="M8 2.5v7.5" />
      <path d="M4.8 7.2L8 10.4l3.2-3.2" />
      <path d="M2.5 12.5v.5a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-.5" />
    </svg>
  );
}

export function IconKey({ size = 16, class: cls }: IconProps) {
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
      <circle cx="5.5" cy="8" r="3" />
      <path d="M8.5 8h5.5M11.8 8v2.2M14 8v1.6" />
    </svg>
  );
}

export function IconEye({ size = 16, class: cls }: IconProps) {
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
      <path d="M1.8 8s2.4-4 6.2-4 6.2 4 6.2 4-2.4 4-6.2 4-6.2-4-6.2-4Z" />
      <circle cx="8" cy="8" r="1.8" />
    </svg>
  );
}

export function IconEyeOff({ size = 16, class: cls }: IconProps) {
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
      <path d="M2.2 2.2l11.6 11.6" />
      <path d="M6.4 4.2A6.5 6.5 0 0 1 8 4c3.8 0 6.2 4 6.2 4a11 11 0 0 1-2.1 2.5" />
      <path d="M4.1 5.6A11 11 0 0 0 1.8 8s2.4 4 6.2 4c.9 0 1.7-.2 2.4-.5" />
    </svg>
  );
}

export function IconBolt({ size = 16, class: cls }: IconProps) {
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
      <path d="M9 1.8L3.4 9h4.2L7 14.2 12.6 7H8.4L9 1.8Z" />
    </svg>
  );
}

export const IconZap = IconBolt;

export function IconChevronDown({ size = 16, class: cls }: IconProps) {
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
      <path d="M4.2 6.2L8 10l3.8-3.8" />
    </svg>
  );
}

export function IconChevronRight({ size = 16, class: cls }: IconProps) {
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
      <path d="M6.2 4.2L10 8l-3.8 3.8" />
    </svg>
  );
}
