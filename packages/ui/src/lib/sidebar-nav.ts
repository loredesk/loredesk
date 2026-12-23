export const SIDEBAR_NAV_ORDER = [
  "/tasks",
  "/projects",
  "/",
  "/graph",
  "/agents",
  "/sleep",
  "/history",
] as const;

export type SidebarNavHref = (typeof SIDEBAR_NAV_ORDER)[number];
