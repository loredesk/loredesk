import type { ComponentChildren } from "preact";
import { IconMenu } from "./Icons.js";
import { Link } from "./Link.js";
import { useMobileNav } from "./MobileNavContext.js";

export interface BreadcrumbItem {
  label: string;
  href?: string;
}

export interface TopBarProps {
  breadcrumbs: BreadcrumbItem[];
  actions?: ComponentChildren;
}

export function TopBar({ breadcrumbs, actions }: TopBarProps) {
  const mobileNav = useMobileNav();

  return (
    <header class="page-topbar">
      <div class="page-topbar-left">
        {mobileNav && (
          <button
            ref={mobileNav.triggerRef}
            type="button"
            class="topbar-menu-btn"
            aria-label={mobileNav.isOpen ? "Close navigation menu" : "Open navigation menu"}
            aria-expanded={mobileNav.isOpen}
            aria-controls={mobileNav.drawerId}
            onClick={mobileNav.toggle}
          >
            <IconMenu size={16} />
          </button>
        )}
        <nav class="breadcrumbs" aria-label="Breadcrumb">
          {breadcrumbs.map((crumb, idx) => {
            const isLast = idx === breadcrumbs.length - 1;
            return (
              <span key={`${crumb.label}-${idx}`} class="breadcrumb-seg">
                {idx > 0 && (
                  <span class="breadcrumb-sep" aria-hidden="true">
                    /
                  </span>
                )}
                {crumb.href && !isLast ? (
                  <Link href={crumb.href} class="breadcrumb-link">
                    {crumb.label}
                  </Link>
                ) : (
                  <span class={isLast ? "breadcrumb-current" : "breadcrumb-muted"}>
                    {crumb.label}
                  </span>
                )}
              </span>
            );
          })}
        </nav>
      </div>
      {actions && <div class="page-topbar-actions">{actions}</div>}
    </header>
  );
}
