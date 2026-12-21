import { createContext, type RefObject } from "preact";
import { useContext, useEffect, useState } from "preact/hooks";

export const MOBILE_NAV_BREAKPOINT_PX = 860;
export const MOBILE_NAV_MEDIA_QUERY = `(max-width: ${MOBILE_NAV_BREAKPOINT_PX}px)`;
export const MOBILE_NAV_DRAWER_ID = "sidebar-drawer";

export type MobileNavAction =
  | { type: "toggle" }
  | { type: "open" }
  | { type: "close" }
  | { type: "route_change" }
  | { type: "escape" }
  | { type: "backdrop_click" }
  | { type: "nav_click" }
  | { type: "search_submit" }
  | { type: "viewport_change"; viewportWidth: number };

/**
 * Pure state transition for the mobile navigation drawer so drawer behavior
 * can be unit-tested in Node without a DOM environment.
 */
export function nextMobileNavState(isOpen: boolean, action: MobileNavAction): boolean {
  switch (action.type) {
    case "toggle":
      return !isOpen;
    case "open":
      return true;
    case "close":
    case "route_change":
    case "escape":
    case "backdrop_click":
    case "nav_click":
    case "search_submit":
      return false;
    case "viewport_change":
      return action.viewportWidth > MOBILE_NAV_BREAKPOINT_PX ? false : isOpen;
  }
}

export interface MobileNavContextValue {
  isOpen: boolean;
  drawerId: string;
  toggle: () => void;
  close: () => void;
  openSearch?: () => void;
  isDark?: boolean;
  onToggleTheme?: () => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
}

export const MobileNavContext = createContext<MobileNavContextValue | null>(null);

export function useMobileNav(): MobileNavContextValue | null {
  return useContext(MobileNavContext);
}

/** Reactive matchMedia hook for the 860px mobile breakpoint. */
export function useIsMobile(): boolean {
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return window.matchMedia(MOBILE_NAV_MEDIA_QUERY).matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mql = window.matchMedia(MOBILE_NAV_MEDIA_QUERY);
    setIsMobile(mql.matches);
    const onChange = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  return isMobile;
}
