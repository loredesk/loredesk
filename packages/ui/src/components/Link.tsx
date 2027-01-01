import type { ComponentChildren, CSSProperties, TargetedMouseEvent } from "preact";
import { navigateTo, withBasePath } from "../lib/router.js";
import { safeHref } from "../lib/safe-href.js";

export interface LinkProps {
  href: string;
  class?: string;
  style?: CSSProperties;
  title?: string;
  "data-testid"?: string;
  onClick?: (event: TargetedMouseEvent<HTMLAnchorElement>) => void;
  children?: ComponentChildren;
}

export function Link({
  href,
  class: className,
  style,
  title,
  "data-testid": testId,
  onClick,
  children,
}: LinkProps) {
  // #003: unsafe schemes (javascript:, data:, vbscript:, protocol-relative //...) render as plain text.
  const safe = safeHref(href);
  if (safe === undefined) {
    return (
      <span class={className} style={style} title={title} data-testid={testId}>
        {children}
      </span>
    );
  }
  const resolvedHref = withBasePath(safe);
  const handleClick = (event: TargetedMouseEvent<HTMLAnchorElement>) => {
    if (onClick) onClick(event);
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    if (safe.startsWith("/") && !safe.startsWith("//")) {
      event.preventDefault();
      navigateTo(safe);
    }
  };

  return (
    <a
      href={resolvedHref}
      class={className}
      style={style}
      title={title}
      data-testid={testId}
      onClick={handleClick}
    >
      {children}
    </a>
  );
}
