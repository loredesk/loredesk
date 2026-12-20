import {
  countActiveProjectFilters,
  type ProjectFilterState,
  type ProjectStatusFilter,
} from "../lib/project-planning.js";
import { IconClose, IconSearch } from "./Icons.js";

export interface ProjectFilterBarProps {
  filters: ProjectFilterState;
  onChange: (next: ProjectFilterState) => void;
  onClear: () => void;
  owners: readonly string[];
  tags: readonly string[];
  overdueCount: number;
  shownTasks: number;
  totalTasks: number;
  shownEpics: number;
}

export function ProjectFilterBar({
  filters,
  onChange,
  onClear,
  owners,
  tags,
  overdueCount,
  shownTasks,
  totalTasks,
  shownEpics,
}: ProjectFilterBarProps) {
  const activeCount = countActiveProjectFilters(filters);

  return (
    <section
      class="project-filter-bar"
      aria-label="Filter project tasks"
      data-testid="project-filter-bar"
    >
      <div class="filter-controls">
        <div class="search-wrap">
          <span class="filter-search-icon">
            <IconSearch size={16} />
          </span>
          <input
            type="search"
            class="filter-input"
            placeholder="Filter tasks, epics, IDs…"
            aria-label="Search tasks and epics"
            value={filters.q}
            onInput={(e) => onChange({ ...filters, q: e.currentTarget.value })}
            data-testid="project-filter-search"
          />
          {filters.q !== "" && (
            <button
              type="button"
              class="filter-search-clear"
              aria-label="Clear search"
              onClick={() => onChange({ ...filters, q: "" })}
              data-testid="project-filter-search-clear"
            >
              <IconClose size={14} />
            </button>
          )}
        </div>

        <select
          class="filter-select"
          aria-label="Filter by status"
          value={filters.status}
          onChange={(e) =>
            onChange({ ...filters, status: e.currentTarget.value as ProjectStatusFilter })
          }
          data-testid="project-filter-status"
        >
          <option value="">All statuses</option>
          <option value="ready">Ready</option>
          <option value="in_progress">In progress</option>
          <option value="blocked_human">Blocked on human</option>
          <option value="waiting">Waiting</option>
          <option value="done">Done</option>
        </select>

        <select
          class="filter-select mono"
          aria-label="Filter by owner"
          value={filters.owner}
          onChange={(e) => onChange({ ...filters, owner: e.currentTarget.value })}
          data-testid="project-filter-owner"
        >
          <option value="">All owners</option>
          <option value="human:">Humans only</option>
          <option value="agent:">Agents only</option>
          {owners.map((owner) => (
            <option key={owner} value={owner}>
              {owner}
            </option>
          ))}
        </select>

        <select
          class="filter-select"
          aria-label="Filter by priority"
          value={filters.priority}
          onChange={(e) =>
            onChange({
              ...filters,
              priority: e.currentTarget.value as ProjectFilterState["priority"],
            })
          }
          data-testid="project-filter-priority"
        >
          <option value="">All priorities</option>
          <option value="0">P0 Urgent</option>
          <option value="1">P1 High</option>
          <option value="2">P2 Normal</option>
          <option value="3">P3 Low</option>
        </select>

        {tags.length > 0 && (
          <select
            class="filter-select"
            aria-label="Filter by label"
            value={filters.tag}
            onChange={(e) => onChange({ ...filters, tag: e.currentTarget.value })}
            data-testid="project-filter-tag"
          >
            <option value="">All labels</option>
            {tags.map((tag) => (
              <option key={tag} value={tag}>
                {tag}
              </option>
            ))}
          </select>
        )}

        <button
          type="button"
          class={`filter-pill is-overdue${filters.overdue ? " is-active" : ""}`}
          aria-pressed={filters.overdue}
          onClick={() => onChange({ ...filters, overdue: !filters.overdue })}
          data-testid="project-filter-overdue"
        >
          <span>Overdue</span>
          {overdueCount > 0 && (
            <span class="pill-count" data-testid="project-filter-overdue-count">
              · {overdueCount}
            </span>
          )}
        </button>

        <button
          type="button"
          class={`filter-pill${filters.hasDue ? " is-active" : ""}`}
          aria-pressed={filters.hasDue}
          onClick={() => onChange({ ...filters, hasDue: !filters.hasDue })}
          data-testid="project-filter-has-due"
        >
          Has due date
        </button>
      </div>

      <div class="filter-meta-row" aria-live="polite">
        <span data-testid="project-filter-summary">
          Showing {shownTasks} of {totalTasks} {totalTasks === 1 ? "task" : "tasks"} across{" "}
          {shownEpics} {shownEpics === 1 ? "epic" : "epics"}
        </span>
        {activeCount > 0 && (
          <div class="row" style={{ gap: "8px" }}>
            <span class="badge badge-neutral" data-testid="project-filter-active-count">
              {activeCount} {activeCount === 1 ? "filter" : "filters"}
            </span>
            <button
              type="button"
              class="btn btn-ghost btn-sm filter-clear-btn"
              onClick={onClear}
              data-testid="project-filter-clear"
            >
              Clear filters
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
