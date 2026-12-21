import type { ComponentChildren } from "preact";
import { IconMenu, IconMoon, IconSearch, IconSun } from "./Icons.js";
import { Link } from "./Link.js";
import { useMobileNav } from "./MobileNavContext.js";

export interface BreadcrumbItem {
  label: string;
  href?: string;
}

export interface TopBarProps {
  breadcrumbs: BreadcrumbItem[];
  actions?: ComponentChildren;
  showThemeToggle?: boolean;
}

export function TopBar({ breadcrumbs, actions, showThemeToggle = true }: TopBarProps) {
  const mobileNav = useMobileNav();
  const hasThemeToggle = showThemeToggle && Boolean(mobileNav?.onToggleTheme);
  const hasMobileSearch = Boolean(mobileNav?.openSearch);
  const hasRightControls = Boolean(actions) || hasThemeToggle || hasMobileSearch;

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
      {hasRightControls && (
        <div class="page-topbar-actions">
          {actions}
          {hasMobileSearch && (
            <button
              type="button"
              class="topbar-search-btn"
              aria-label="Search knowledge"
              title="Search knowledge"
              data-testid="topbar-mobile-search-btn"
              onClick={mobileNav?.openSearch}
            >
              <IconSearch size={16} />
            </button>
          )}
          {hasThemeToggle && (
            <button
              type="button"
              class="topbar-theme-btn topbar-theme-icon-btn"
              aria-label={mobileNav?.isDark ? "Switch to light theme" : "Switch to dark theme"}
              title={mobileNav?.isDark ? "Light theme" : "Dark theme"}
              onClick={mobileNav?.onToggleTheme}
            >
              {mobileNav?.isDark ? <IconSun size={16} /> : <IconMoon size={16} />}
            </button>
          )}
        </div>
      )}
    </header>
  );
}
