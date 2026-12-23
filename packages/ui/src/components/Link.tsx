import type { ComponentChildren, CSSProperties, TargetedMouseEvent } from "preact";
import { navigateTo, withBasePath } from "../lib/router.js";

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
  const resolvedHref = withBasePath(href);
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
    if (href.startsWith("/") && !href.startsWith("//")) {
      event.preventDefault();
      navigateTo(href);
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
