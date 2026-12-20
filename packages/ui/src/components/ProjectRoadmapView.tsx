import { useRef, useState } from "preact/hooks";
import { shortTaskId, stripActorPrefix } from "../lib/format.js";
import {
  computeBarGeometry,
  computeRoadmapWindow,
  dateToTimelinePercent,
  formatScheduleShortDate,
  type RoadmapZoom,
  referenceYearOf,
} from "../lib/project-planning.js";
import { tasksHref } from "../lib/router.js";
import type { ProjectRoadmapOutput, RoadmapEpic, RoadmapItem } from "../lib/types.js";
import {
  IconBlockedDot,
  IconCancelledRing,
  IconCheckCircle,
  IconChevron,
  IconChevronsVertical,
  IconClaimedRing,
  IconReadyRing,
  IconWaitingRing,
} from "./Icons.js";
import { InlineDateEditor } from "./InlineDateEditor.js";
import { Link } from "./Link.js";

export interface ProjectRoadmapViewProps {
  roadmap: ProjectRoadmapOutput | null;
  today: string;
  zoom: RoadmapZoom;
  onZoomChange: (zoom: RoadmapZoom) => void;
  collapsed: Readonly<Record<string, boolean>>;
  hasActiveFilters: boolean;
  activeFilterLabels: readonly string[];
  allCollapsed: boolean;
  hasContainers: boolean;
  onToggleCollapse: (id: string) => void;
  onToggleCollapseAll: () => void;
  onClearFilters: () => void;
  editingDateId: string | null;
  onOpenDateEditor: (id: string | null) => void;
  onSaveDates: (
    itemId: string,
    dates: { start_date: string | null; due_date: string | null },
  ) => Promise<void>;
  readOnly?: boolean;
}

function capitalize(str: string): string {
  return str ? str.charAt(0).toUpperCase() + str.slice(1) : str;
}

function kindBadgeClass(kind: string): string {
  const k = kind.toLowerCase();
  if (k === "epic") return "badge badge-epic";
  if (k === "story") return "badge badge-story";
  return "badge badge-neutral";
}

function renderRoadmapStatusIcon(item: Pick<RoadmapItem, "state" | "ready" | "blocked_on_human">) {
  if (item.state === "done") return <IconCheckCircle />;
  if (item.state === "cancelled") return <IconCancelledRing />;
  if (item.blocked_on_human || item.state === "blocked") return <IconBlockedDot />;
  if (item.state === "claimed") return <IconClaimedRing />;
  if (item.ready) return <IconReadyRing />;
  return <IconWaitingRing />;
}

function taskBarStateClass(item: RoadmapItem): string {
  if (item.is_overdue) return " is-overdue";
  if (item.state === "done") return " is-done";
  if (item.blocked_on_human || item.state === "blocked") return " is-blocked";
  if (item.state === "claimed") return " is-claimed";
  return "";
}

function milestoneStateClass(item: RoadmapItem): string {
  if (item.is_overdue) return " is-overdue";
  if (item.is_due_today) return " is-today";
  if (item.blocked_on_human || item.state === "blocked") return " is-blocked";
  return "";
}

function epicToSchedulable(epic: RoadmapEpic) {
  return {
    state: epic.state,
    start_date: epic.start_date,
    due_date: epic.due_date,
    schedule: {
      effective_start_date: epic.effective_start_date,
      effective_due_date: epic.effective_due_date,
      schedule_source: epic.schedule_source,
      is_overdue: epic.overdue_count > 0 && Boolean(epic.due_date),
      is_due_today: false,
    },
  };
}

function itemToSchedulable(item: RoadmapItem) {
  return {
    state: item.state,
    start_date: item.start_date,
    due_date: item.due_date,
    schedule: {
      effective_start_date: item.effective_start_date,
      effective_due_date: item.effective_due_date,
      schedule_source: item.schedule_source,
      is_overdue: item.is_overdue,
      is_due_today: item.is_due_today,
      days_overdue: item.days_overdue,
    },
  };
}

export function ProjectRoadmapView({
  roadmap,
  today,
  zoom,
  onZoomChange,
  collapsed,
  hasActiveFilters,
  activeFilterLabels,
  allCollapsed,
  hasContainers,
  onToggleCollapse,
  onToggleCollapseAll,
  onClearFilters,
  editingDateId,
  onOpenDateEditor,
  onSaveDates,
  readOnly = false,
}: ProjectRoadmapViewProps) {
  const [unscheduledOpen, setUnscheduledOpen] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const todayLineRef = useRef<HTMLDivElement>(null);

  const effectiveToday = roadmap?.today ?? today;
  const refYear = referenceYearOf(effectiveToday);
  const timeline = computeRoadmapWindow(
    roadmap?.window.start_date ?? null,
    roadmap?.window.end_date ?? null,
    effectiveToday,
    zoom,
  );

  const gridCols = timeline.ticks.map((t) => `${t.days}fr`).join(" ");
  const minTableWidth = zoom === "weeks" ? Math.max(980, 280 + timeline.ticks.length * 116) : 980;

  const handleScrollToToday = () => {
    const scroller = scrollRef.current;
    const line = todayLineRef.current;
    if (!scroller || !line) return;
    const trackParent = line.offsetParent as HTMLElement | null;
    const trackOffset = trackParent ? trackParent.offsetLeft : 280;
    const targetLeft = trackOffset + line.offsetLeft - scroller.clientWidth * 0.5;
    scroller.scrollTo({
      left: Math.max(0, targetLeft),
      behavior: "smooth",
    });
  };

  const summary = roadmap?.summary ?? {
    total_tasks: 0,
    scheduled_count: 0,
    unscheduled_count: 0,
    overdue_count: 0,
    due_today_count: 0,
    blocked_on_human_count: 0,
  };

  const epics = roadmap?.epics ?? [];
  const unscheduled = roadmap?.unscheduled ?? [];

  const renderGridLines = () => (
    <div class="roadmap-gridlines" style={{ gridTemplateColumns: gridCols }}>
      {timeline.ticks.map((tick) => (
        <div key={tick.key} class="roadmap-gridcell" />
      ))}
    </div>
  );

  return (
    <div class="stack" data-testid="project-roadmap-view">
      {/* Compact KPI summary strip */}
      <div class="roadmap-summary-strip" data-testid="roadmap-summary-strip">
        <span class="kpi-chip">
          Scheduled <strong>{summary.scheduled_count}</strong>
        </span>
        <span class="kpi-chip">
          Overdue{" "}
          <strong class={summary.overdue_count > 0 ? "is-overdue-val" : ""}>
            {summary.overdue_count}
          </strong>
        </span>
        <span class="kpi-chip">
          Blocked on human{" "}
          <strong class={summary.blocked_on_human_count > 0 ? "is-blocked-val" : ""}>
            {summary.blocked_on_human_count}
          </strong>
        </span>
        <span class="kpi-chip">
          Unscheduled <strong>{summary.unscheduled_count}</strong>
        </span>
      </div>

      {/* Roadmap toolbar */}
      <div class="roadmap-toolbar">
        <div class="row">
          <div class="segmented" role="toolbar" aria-label="Timeline zoom">
            <button
              type="button"
              class={`segmented-item${zoom === "weeks" ? " active" : ""}`}
              aria-pressed={zoom === "weeks"}
              onClick={() => onZoomChange("weeks")}
              data-testid="roadmap-zoom-weeks"
            >
              Weeks
            </button>
            <button
              type="button"
              class={`segmented-item${zoom === "months" ? " active" : ""}`}
              aria-pressed={zoom === "months"}
              onClick={() => onZoomChange("months")}
              data-testid="roadmap-zoom-months"
            >
              Months
            </button>
            <button
              type="button"
              class={`segmented-item${zoom === "quarters" ? " active" : ""}`}
              aria-pressed={zoom === "quarters"}
              onClick={() => onZoomChange("quarters")}
              data-testid="roadmap-zoom-quarters"
            >
              Quarters
            </button>
          </div>

          <button
            type="button"
            class="btn btn-sm"
            onClick={handleScrollToToday}
            data-testid="roadmap-today-btn"
          >
            Today
          </button>

          {hasContainers && (
            <button
              type="button"
              class="btn btn-sm"
              aria-expanded={!allCollapsed}
              onClick={onToggleCollapseAll}
              data-testid="roadmap-collapse-all-btn"
            >
              <IconChevronsVertical size={16} collapsed={allCollapsed} />
              <span>{allCollapsed ? "Expand all" : "Collapse all"}</span>
            </button>
          )}
        </div>

        <div class="roadmap-legend">
          <span class="legend-item">
            <span class="legend-swatch is-epic" />
            Epic
          </span>
          <span class="legend-item">
            <span class="legend-swatch is-claimed" />
            In progress
          </span>
          <span class="legend-item">
            <span class="legend-swatch is-blocked" />
            Blocked
          </span>
          <span class="legend-item">
            <span class="legend-swatch is-overdue" />
            Overdue
          </span>
          <span class="legend-item">
            <span class="legend-swatch is-done" />
            Done
          </span>
          <span class="legend-item">
            <span class="legend-diamond" />
            Milestone
          </span>
        </div>
      </div>

      {/* Empty state */}
      {epics.length === 0 && unscheduled.length === 0 ? (
        <div class="empty-card" data-testid="roadmap-empty-state">
          <strong style={{ fontSize: "14px" }}>
            {hasActiveFilters ? "No tasks match these filters" : "No tasks in this project yet"}
          </strong>
          {hasActiveFilters && activeFilterLabels.length > 0 && (
            <span class="muted" style={{ fontSize: "12.5px" }}>
              Active: {activeFilterLabels.join(" · ")}
            </span>
          )}
          {hasActiveFilters && (
            <button
              type="button"
              class="btn btn-sm"
              onClick={onClearFilters}
              data-testid="roadmap-empty-clear"
            >
              Clear filters
            </button>
          )}
        </div>
      ) : (
        <>
          {epics.length > 0 && (
            <>
              {/* Desktop Gantt timeline (> 640px) */}
              <div class="roadmap-shell" data-testid="roadmap-desktop-shell">
                <div class="roadmap-scroll" ref={scrollRef}>
                  <div class="roadmap-table" style={{ minWidth: `${minTableWidth}px` }}>
                    <div class="roadmap-row is-header">
                      <div class="roadmap-left">Epic / Task</div>
                      <div class="roadmap-track">
                        <div class="roadmap-header-ticks" style={{ gridTemplateColumns: gridCols }}>
                          {timeline.ticks.map((tick) => (
                            <div key={tick.key} class="roadmap-tick">
                              <strong>{tick.label}</strong>
                              <span>{tick.sub}</span>
                            </div>
                          ))}
                        </div>
                        {timeline.todayInWindow && (
                          <>
                            <div
                              ref={todayLineRef}
                              class="today-line"
                              style={{ left: `${timeline.todayPct}%` }}
                              data-testid="roadmap-today-line"
                            />
                            <div
                              class="today-pill"
                              style={{ left: `${timeline.todayPct}%` }}
                              data-testid="roadmap-today-pill"
                            >
                              Today · {formatScheduleShortDate(effectiveToday, refYear)}
                            </div>
                          </>
                        )}
                      </div>
                    </div>

                    {epics.map((epic) => {
                      const isOpen = hasActiveFilters ? true : !collapsed[epic.id];
                      const hasDates =
                        epic.schedule_source !== "none" &&
                        Boolean(epic.effective_start_date || epic.effective_due_date);
                      const effStart = epic.effective_start_date ?? epic.effective_due_date ?? "";
                      const effEnd = epic.effective_due_date ?? epic.effective_start_date ?? "";
                      const epicGeo = hasDates
                        ? computeBarGeometry(
                            effStart,
                            effEnd,
                            timeline.startDate,
                            timeline.totalDays,
                            4,
                          )
                        : null;
                      const epicDateRangeLabel =
                        effStart === effEnd
                          ? formatScheduleShortDate(effEnd, refYear)
                          : `${formatScheduleShortDate(effStart, refYear)} → ${formatScheduleShortDate(effEnd, refYear)}`;
                      const epicAria = `${capitalize(epic.kind)}: ${epic.title}, ${
                        hasDates ? `${effStart} to ${effEnd}` : "unscheduled"
                      }, ${epic.percent_done}% done${
                        epic.blocked_on_human_count > 0
                          ? `, ${epic.blocked_on_human_count} blocked on human`
                          : ""
                      }`;

                      return (
                        <div key={epic.id} class="roadmap-epic-group">
                          <div class="roadmap-row is-epic" data-testid={`roadmap-epic-${epic.id}`}>
                            <div class="roadmap-left">
                              <div class="roadmap-left-title">
                                {epic.children.length > 0 && (
                                  <button
                                    type="button"
                                    class="tree-toggle"
                                    aria-expanded={isOpen}
                                    aria-controls={`roadmap-children-${epic.id}`}
                                    aria-label={isOpen ? "Collapse epic" : "Expand epic"}
                                    onClick={() => onToggleCollapse(epic.id)}
                                  >
                                    <IconChevron open={isOpen} size={13} />
                                  </button>
                                )}
                                <span class={kindBadgeClass(epic.kind)}>
                                  {capitalize(epic.kind)}
                                </span>
                                <Link href={tasksHref(epic.id)} class="tree-task-title">
                                  {epic.title}
                                </Link>
                              </div>
                              {epic.blocked_on_human_count > 0 ? (
                                <span
                                  class="badge badge-blocked"
                                  title={`${epic.blocked_on_human_count} blocked on human`}
                                >
                                  {epic.blocked_on_human_count}
                                </span>
                              ) : (
                                <span class="mono muted" style={{ fontSize: "11px" }}>
                                  {epic.percent_done}%
                                </span>
                              )}
                            </div>

                            <div class="roadmap-track">
                              {renderGridLines()}
                              {timeline.todayInWindow && (
                                <div class="today-line" style={{ left: `${timeline.todayPct}%` }} />
                              )}
                              {epicGeo && (
                                <Link
                                  href={tasksHref(epic.id)}
                                  class={`rm-bar is-epic${epic.schedule_source === "derived" ? " is-derived" : ""}`}
                                  style={{
                                    left: `${epicGeo.leftPct}%`,
                                    width: `${epicGeo.widthPct}%`,
                                  }}
                                  aria-label={epicAria}
                                  title={`${epic.title} (${epic.schedule_source}): ${effStart} → ${effEnd}`}
                                >
                                  <span class="mono">{epic.percent_done}%</span>
                                  <span>{epicDateRangeLabel}</span>
                                  {epic.schedule_source === "derived" && (
                                    <span class="rm-auto-tag">(auto)</span>
                                  )}
                                  {epic.blocked_on_human_count > 0 && (
                                    <span class="badge badge-blocked rm-bar-pill">
                                      {epic.blocked_on_human_count} blocked
                                    </span>
                                  )}
                                  <span
                                    class="rm-epic-progress"
                                    style={{ width: `${epic.percent_done}%` }}
                                  />
                                </Link>
                              )}
                            </div>
                          </div>

                          {isOpen && epic.children.length > 0 && (
                            <div id={`roadmap-children-${epic.id}`}>
                              {epic.children.map((child) => {
                                const stateCls = taskBarStateClass(child);
                                const dCls = milestoneStateClass(child);
                                const ownerShort = stripActorPrefix(
                                  child.lease_owner ?? child.assignee ?? "",
                                );

                                if (child.is_milestone && child.due_date) {
                                  const pos = dateToTimelinePercent(
                                    child.due_date,
                                    timeline.startDate,
                                    timeline.totalDays,
                                  );
                                  const mLabel = child.is_overdue
                                    ? `Overdue · ${formatScheduleShortDate(child.due_date, refYear)}`
                                    : child.is_due_today
                                      ? "Due today"
                                      : formatScheduleShortDate(child.due_date, refYear);
                                  const mAria = `Milestone: ${child.title}, due ${child.due_date}${
                                    child.is_overdue ? ", overdue" : ""
                                  }${child.blocked_on_human ? ", blocked on human" : ""}`;

                                  return (
                                    <div
                                      key={child.id}
                                      class="roadmap-row"
                                      data-testid={`roadmap-task-${child.id}`}
                                    >
                                      <div class="roadmap-left is-task">
                                        <div class="roadmap-left-title">
                                          {renderRoadmapStatusIcon(child)}
                                          {child.kind.toLowerCase() === "story" && (
                                            <span class={kindBadgeClass(child.kind)}>
                                              {capitalize(child.kind)}
                                            </span>
                                          )}
                                          <Link
                                            href={tasksHref(child.id)}
                                            class={`tree-task-title${
                                              child.state === "done" || child.state === "cancelled"
                                                ? " is-done"
                                                : ""
                                            }`}
                                          >
                                            {child.title}
                                          </Link>
                                        </div>
                                      </div>

                                      <div class="roadmap-track">
                                        {renderGridLines()}
                                        {timeline.todayInWindow && (
                                          <div
                                            class="today-line"
                                            style={{ left: `${timeline.todayPct}%` }}
                                          />
                                        )}
                                        <Link
                                          href={tasksHref(child.id)}
                                          class="rm-milestone-wrap"
                                          style={{ left: `${pos}%` }}
                                          aria-label={mAria}
                                          title={`${child.title} (Due ${child.due_date})`}
                                        >
                                          <span class={`rm-diamond${dCls}`} />
                                          <span class={`rm-milestone-lbl${dCls}`}>{mLabel}</span>
                                        </Link>
                                      </div>
                                    </div>
                                  );
                                }

                                const s =
                                  child.effective_start_date ??
                                  child.start_date ??
                                  child.effective_due_date ??
                                  child.due_date ??
                                  "";
                                const e =
                                  child.effective_due_date ??
                                  child.due_date ??
                                  child.effective_start_date ??
                                  child.start_date ??
                                  "";
                                const geo = computeBarGeometry(
                                  s,
                                  e,
                                  timeline.startDate,
                                  timeline.totalDays,
                                  3.5,
                                );
                                const tAria = `${capitalize(child.kind)}: ${child.title}, ${s} to ${e}, ${child.state}${
                                  child.is_overdue ? ", overdue" : ""
                                }${child.blocked_on_human ? ", blocked on human" : ""}`;

                                return (
                                  <div
                                    key={child.id}
                                    class="roadmap-row"
                                    data-testid={`roadmap-task-${child.id}`}
                                  >
                                    <div class="roadmap-left is-task">
                                      <div class="roadmap-left-title">
                                        {renderRoadmapStatusIcon(child)}
                                        {child.kind.toLowerCase() === "story" && (
                                          <span class={kindBadgeClass(child.kind)}>
                                            {capitalize(child.kind)}
                                          </span>
                                        )}
                                        <Link
                                          href={tasksHref(child.id)}
                                          class={`tree-task-title${
                                            child.state === "done" || child.state === "cancelled"
                                              ? " is-done"
                                              : ""
                                          }`}
                                        >
                                          {child.title}
                                        </Link>
                                      </div>
                                    </div>

                                    <div class="roadmap-track">
                                      {renderGridLines()}
                                      {timeline.todayInWindow && (
                                        <div
                                          class="today-line"
                                          style={{ left: `${timeline.todayPct}%` }}
                                        />
                                      )}
                                      <Link
                                        href={tasksHref(child.id)}
                                        class={`rm-bar${stateCls}`}
                                        style={{
                                          left: `${geo.leftPct}%`,
                                          width: `${geo.widthPct}%`,
                                        }}
                                        aria-label={tAria}
                                        title={`${child.title}: ${s} → ${e}`}
                                      >
                                        {ownerShort && <span class="mono">{ownerShort}</span>}
                                        <span>
                                          {child.is_overdue
                                            ? "Overdue"
                                            : formatScheduleShortDate(e, refYear)}
                                        </span>
                                      </Link>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* Mobile card timeline (<= 640px) */}
              <div class="roadmap-mobile-list" data-testid="roadmap-mobile-list">
                <div class="rm-mobile-window">
                  <span class="mono">
                    {formatScheduleShortDate(timeline.startDate, refYear)} →{" "}
                    {formatScheduleShortDate(timeline.endDate, refYear)}
                  </span>
                  <span class="mono rm-mobile-today">
                    Today · {formatScheduleShortDate(effectiveToday, refYear)}
                  </span>
                </div>

                {epics.map((epic) => {
                  const isOpen = hasActiveFilters ? true : !collapsed[epic.id];
                  const hasDates =
                    epic.schedule_source !== "none" &&
                    Boolean(epic.effective_start_date || epic.effective_due_date);
                  const effStart = epic.effective_start_date ?? epic.effective_due_date ?? "";
                  const effEnd = epic.effective_due_date ?? epic.effective_start_date ?? "";
                  const epicGeo = hasDates
                    ? computeBarGeometry(
                        effStart,
                        effEnd,
                        timeline.startDate,
                        timeline.totalDays,
                        4,
                      )
                    : null;

                  return (
                    <div key={epic.id} class="rm-mobile-epic-card">
                      <div class="rm-mobile-epic-head">
                        <div class="space-between" style={{ flexWrap: "nowrap" }}>
                          <div class="tree-row-left">
                            {epic.children.length > 0 && (
                              <button
                                type="button"
                                class="tree-toggle"
                                aria-expanded={isOpen}
                                aria-label={isOpen ? "Collapse epic" : "Expand epic"}
                                onClick={() => onToggleCollapse(epic.id)}
                              >
                                <IconChevron open={isOpen} size={13} />
                              </button>
                            )}
                            <span class={kindBadgeClass(epic.kind)}>{capitalize(epic.kind)}</span>
                            <Link href={tasksHref(epic.id)} class="rm-mobile-epic-title">
                              {epic.title}
                            </Link>
                          </div>
                          <span class="mono muted" style={{ fontSize: "12px", flexShrink: 0 }}>
                            {epic.percent_done}%
                          </span>
                        </div>

                        <div class="space-between">
                          {epic.blocked_on_human_count > 0 ? (
                            <span class="badge badge-blocked">
                              {epic.blocked_on_human_count} blocked on human
                            </span>
                          ) : (
                            <span class="muted" style={{ fontSize: "11.5px" }}>
                              {epic.children.length} scheduled
                            </span>
                          )}
                          <InlineDateEditor
                            itemId={epic.id}
                            item={epicToSchedulable(epic)}
                            today={effectiveToday}
                            isContainer
                            readOnly={readOnly}
                            isOpen={editingDateId === epic.id}
                            onOpenChange={(open) => onOpenDateEditor(open ? epic.id : null)}
                            onSave={onSaveDates}
                          />
                        </div>

                        <div class="rm-mini-track">
                          {timeline.todayInWindow && (
                            <div class="today-line" style={{ left: `${timeline.todayPct}%` }} />
                          )}
                          {epicGeo && (
                            <div
                              class={`rm-mini-bar is-epic${epic.schedule_source === "derived" ? " is-derived" : ""}`}
                              style={{ left: `${epicGeo.leftPct}%`, width: `${epicGeo.widthPct}%` }}
                            />
                          )}
                        </div>
                      </div>

                      {isOpen &&
                        epic.children.map((child) => {
                          const stateCls = taskBarStateClass(child);
                          const dCls = milestoneStateClass(child);
                          const isMilestone = child.is_milestone && Boolean(child.due_date);
                          const s =
                            child.effective_start_date ??
                            child.start_date ??
                            child.effective_due_date ??
                            child.due_date ??
                            "";
                          const e =
                            child.effective_due_date ??
                            child.due_date ??
                            child.effective_start_date ??
                            child.start_date ??
                            "";
                          const geo = !isMilestone
                            ? computeBarGeometry(s, e, timeline.startDate, timeline.totalDays, 4)
                            : null;
                          const mPos =
                            isMilestone && child.due_date
                              ? dateToTimelinePercent(
                                  child.due_date,
                                  timeline.startDate,
                                  timeline.totalDays,
                                )
                              : 0;

                          return (
                            <div key={child.id} class="rm-mobile-task-row">
                              <div class="tree-row-left">
                                {renderRoadmapStatusIcon(child)}
                                <Link
                                  href={tasksHref(child.id)}
                                  class={`tree-task-title${
                                    child.state === "done" || child.state === "cancelled"
                                      ? " is-done"
                                      : ""
                                  }`}
                                >
                                  {child.title}
                                </Link>
                              </div>
                              <div class="space-between">
                                <span class="mono muted" style={{ fontSize: "11.5px" }}>
                                  {child.lease_owner ?? child.assignee ?? "anyone"}
                                </span>
                                <InlineDateEditor
                                  itemId={child.id}
                                  item={itemToSchedulable(child)}
                                  today={effectiveToday}
                                  readOnly={readOnly}
                                  isOpen={editingDateId === child.id}
                                  onOpenChange={(open) => onOpenDateEditor(open ? child.id : null)}
                                  onSave={onSaveDates}
                                />
                              </div>
                              <div class="rm-mini-track">
                                {timeline.todayInWindow && (
                                  <div
                                    class="today-line"
                                    style={{ left: `${timeline.todayPct}%` }}
                                  />
                                )}
                                {isMilestone ? (
                                  <div
                                    class={`rm-mini-diamond${dCls}`}
                                    style={{ left: `${mPos}%` }}
                                  />
                                ) : (
                                  geo && (
                                    <div
                                      class={`rm-mini-bar${stateCls}`}
                                      style={{ left: `${geo.leftPct}%`, width: `${geo.widthPct}%` }}
                                    />
                                  )
                                )}
                              </div>
                            </div>
                          );
                        })}
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {/* Unscheduled collapsible tray */}
          {unscheduled.length > 0 && (
            <section
              class="unscheduled-card"
              aria-label="Unscheduled tasks"
              data-testid="roadmap-unscheduled-card"
            >
              <button
                type="button"
                class="unscheduled-head"
                aria-expanded={unscheduledOpen}
                onClick={() => setUnscheduledOpen((v) => !v)}
                data-testid="roadmap-unscheduled-toggle"
              >
                <span class="row">
                  <IconChevron open={unscheduledOpen} size={14} />
                  <strong style={{ fontSize: "13px" }}>Unscheduled ({unscheduled.length})</strong>
                  <span class="muted" style={{ fontSize: "12px" }}>
                    Tasks without start or due dates
                  </span>
                </span>
                {!readOnly && (
                  <span class="muted" style={{ fontSize: "11.5px" }}>
                    Click Set dates to place on timeline
                  </span>
                )}
              </button>

              {unscheduledOpen && (
                <div>
                  {unscheduled.map((t) => (
                    <div
                      key={t.id}
                      class="tree-row"
                      data-testid={`roadmap-unscheduled-row-${t.id}`}
                    >
                      <div class="tree-row-left">
                        {renderRoadmapStatusIcon(t)}
                        <span class={kindBadgeClass(t.kind)}>{capitalize(t.kind)}</span>
                        <Link
                          href={tasksHref(t.id)}
                          class={`tree-task-title${
                            t.state === "done" || t.state === "cancelled" ? " is-done" : ""
                          }`}
                        >
                          {t.title}
                        </Link>
                        <span class="mono muted" style={{ fontSize: "11px", flexShrink: 0 }}>
                          {shortTaskId(t.id)}
                        </span>
                      </div>
                      <div class="tree-row-right">
                        {t.assignee && (
                          <span class="mono muted" style={{ fontSize: "11.5px" }}>
                            {t.assignee}
                          </span>
                        )}
                        <InlineDateEditor
                          itemId={t.id}
                          item={itemToSchedulable(t)}
                          today={effectiveToday}
                          readOnly={readOnly}
                          emptyLabel="Set dates"
                          isOpen={editingDateId === t.id}
                          onOpenChange={(open) => onOpenDateEditor(open ? t.id : null)}
                          onSave={onSaveDates}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}
