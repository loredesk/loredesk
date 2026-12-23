import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  type FilterTreeNode,
  filterTreeNodes,
  getNodeTriState,
  isOnlyBranch,
  type TreeKey,
  type TriState,
  toggleOnlyBranch,
  toggleTreeNode,
} from "../lib/graph-filter-tree.js";

export interface GraphFilterTreeProps {
  roots: readonly FilterTreeNode[];
  allLeafKeys: readonly TreeKey[];
  excludedKeys: ReadonlySet<TreeKey>;
  expandedKeys: ReadonlySet<TreeKey>;
  resolveColor: (colorKey: string | null) => string | null;
  onChangeExcluded: (next: Set<TreeKey>) => void;
  onToggleExpanded: (key: TreeKey) => void;
  truncatedNotice?: string;
}

interface VisibleRow {
  node: FilterTreeNode;
  level: number;
  parentKey: TreeKey | null;
  hasChildren: boolean;
  isExpanded: boolean;
}

interface TriCheckboxProps {
  state: TriState;
  label: string;
  onToggle: () => void;
}

function TriCheckbox({ state, label, onToggle }: TriCheckboxProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    if (inputRef.current) {
      inputRef.current.indeterminate = state === "mixed";
    }
  }, [state]);

  return (
    <input
      ref={inputRef}
      type="checkbox"
      class="graph-tree-checkbox"
      tabIndex={-1}
      checked={state === "checked"}
      aria-label={label}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => {
        e.stopPropagation();
        onToggle();
      }}
    />
  );
}

function ariaCheckedValue(state: TriState): "true" | "false" | "mixed" {
  if (state === "checked") return "true";
  if (state === "unchecked") return "false";
  return "mixed";
}

export function GraphFilterTree({
  roots,
  allLeafKeys,
  excludedKeys,
  expandedKeys,
  resolveColor,
  onChangeExcluded,
  onToggleExpanded,
  truncatedNotice,
}: GraphFilterTreeProps) {
  const [filterQuery, setFilterQuery] = useState("");
  const [focusedKey, setFocusedKey] = useState<TreeKey | null>(null);
  const itemRefs = useRef<Map<TreeKey, HTMLLIElement>>(new Map());

  const isFiltering = filterQuery.trim() !== "";

  const filteredRoots = useMemo(() => filterTreeNodes(roots, filterQuery), [roots, filterQuery]);

  const visibleRows = useMemo(() => {
    const rows: VisibleRow[] = [];
    const walk = (nodes: readonly FilterTreeNode[], level: number, parentKey: TreeKey | null) => {
      for (const node of nodes) {
        const hasChildren = node.children.length > 0;
        const isExpanded = hasChildren && (isFiltering || expandedKeys.has(node.key));
        rows.push({ node, level, parentKey, hasChildren, isExpanded });
        if (isExpanded) {
          walk(node.children, level + 1, node.key);
        }
      }
    };
    walk(filteredRoots, 1, null);
    return rows;
  }, [filteredRoots, expandedKeys, isFiltering]);

  const rowIndexByKey = useMemo(() => {
    const map = new Map<TreeKey, number>();
    visibleRows.forEach((row, idx) => {
      map.set(row.node.key, idx);
    });
    return map;
  }, [visibleRows]);

  const effectiveFocusedKey: TreeKey | null =
    focusedKey !== null && rowIndexByKey.has(focusedKey)
      ? focusedKey
      : (visibleRows[0]?.node.key ?? null);

  const focusRow = useCallback((key: TreeKey) => {
    setFocusedKey(key);
    const el = itemRefs.current.get(key);
    if (el) {
      el.focus();
    }
  }, []);

  const handleReset = useCallback(() => {
    setFilterQuery("");
    if (excludedKeys.size > 0) {
      onChangeExcluded(new Set<TreeKey>());
    }
  }, [excludedKeys.size, onChangeExcluded]);

  const handleItemKeyDown = useCallback(
    (e: KeyboardEvent, row: VisibleRow) => {
      if (e.target !== e.currentTarget) return;
      const idx = rowIndexByKey.get(row.node.key);
      if (idx === undefined) return;

      switch (e.key) {
        case "ArrowDown": {
          e.preventDefault();
          e.stopPropagation();
          const next = visibleRows[idx + 1];
          if (next) focusRow(next.node.key);
          break;
        }
        case "ArrowUp": {
          e.preventDefault();
          e.stopPropagation();
          const prev = visibleRows[idx - 1];
          if (prev) focusRow(prev.node.key);
          break;
        }
        case "ArrowRight": {
          e.preventDefault();
          e.stopPropagation();
          if (row.hasChildren) {
            if (!row.isExpanded && !isFiltering) {
              onToggleExpanded(row.node.key);
            } else {
              const firstChild = row.node.children[0];
              if (firstChild) focusRow(firstChild.key);
            }
          }
          break;
        }
        case "ArrowLeft": {
          e.preventDefault();
          e.stopPropagation();
          if (row.hasChildren && row.isExpanded && !isFiltering) {
            onToggleExpanded(row.node.key);
          } else if (row.parentKey !== null) {
            focusRow(row.parentKey);
          }
          break;
        }
        case "Home": {
          e.preventDefault();
          e.stopPropagation();
          const first = visibleRows[0];
          if (first) focusRow(first.node.key);
          break;
        }
        case "End": {
          e.preventDefault();
          e.stopPropagation();
          const last = visibleRows[visibleRows.length - 1];
          if (last) focusRow(last.node.key);
          break;
        }
        case " ": {
          e.preventDefault();
          e.stopPropagation();
          onChangeExcluded(toggleTreeNode(row.node, excludedKeys));
          break;
        }
        case "Enter": {
          e.preventDefault();
          e.stopPropagation();
          onChangeExcluded(toggleOnlyBranch(row.node, allLeafKeys, excludedKeys));
          break;
        }
      }
    },
    [
      rowIndexByKey,
      visibleRows,
      focusRow,
      isFiltering,
      onToggleExpanded,
      onChangeExcluded,
      excludedKeys,
      allLeafKeys,
    ],
  );

  const showReset = excludedKeys.size > 0 || isFiltering;

  const renderNodes = (
    nodes: readonly FilterTreeNode[],
    level: number,
    parentKey: TreeKey | null,
  ) =>
    nodes.map((node) => {
      const hasChildren = node.children.length > 0;
      const isExpanded = hasChildren && (isFiltering || expandedKeys.has(node.key));
      const state = getNodeTriState(node, excludedKeys);
      const onlyActive = isOnlyBranch(node, allLeafKeys, excludedKeys);
      const dotColor = resolveColor(node.colorKey);
      const isTaskDot = node.kind === "task-project" || node.kind === "task-none";
      const isFocused = effectiveFocusedKey === node.key;
      const rowMeta: VisibleRow = { node, level, parentKey, hasChildren, isExpanded };
      const tooltipKey = node.key === "" ? "(root)" : node.key;

      return (
        <li
          key={node.key}
          ref={(el) => {
            if (el) {
              itemRefs.current.set(node.key, el);
            } else {
              itemRefs.current.delete(node.key);
            }
          }}
          class="graph-tree-item"
          role="treeitem"
          aria-level={level}
          aria-checked={ariaCheckedValue(state)}
          aria-expanded={hasChildren ? isExpanded : undefined}
          tabIndex={isFocused ? 0 : -1}
          onFocus={() => setFocusedKey(node.key)}
          onClick={(e) => {
            e.stopPropagation();
            setFocusedKey(node.key);
            onChangeExcluded(toggleTreeNode(node, excludedKeys));
          }}
          onKeyDown={(e) => handleItemKeyDown(e, rowMeta)}
        >
          <div
            class={`graph-tree-row${isFocused ? " is-focused" : ""}`}
            style={{ paddingLeft: `${4 + (level - 1) * 16}px` }}
          >
            <button
              type="button"
              class={`graph-tree-chev${hasChildren ? "" : " is-empty"}`}
              tabIndex={-1}
              aria-hidden="true"
              disabled={!hasChildren}
              onClick={(e) => {
                e.stopPropagation();
                setFocusedKey(node.key);
                if (hasChildren && !isFiltering) {
                  onToggleExpanded(node.key);
                }
              }}
            >
              {hasChildren ? (isExpanded ? "▾" : "▸") : ""}
            </button>

            <TriCheckbox
              state={state}
              label={tooltipKey}
              onToggle={() => {
                setFocusedKey(node.key);
                onChangeExcluded(toggleTreeNode(node, excludedKeys));
              }}
            />

            {dotColor !== null && (
              <span
                class={`graph-tree-dot${isTaskDot ? " graph-tree-dot-task" : ""}`}
                style={{ background: dotColor }}
                aria-hidden="true"
              />
            )}

            <span
              class={`graph-tree-label${state === "unchecked" ? " is-unchecked" : ""}`}
              title={tooltipKey}
            >
              {node.label}
            </span>

            {allLeafKeys.length > node.leafKeys.length && (
              <button
                type="button"
                class={`graph-tree-only${onlyActive ? " is-active" : ""}`}
                tabIndex={-1}
                title={onlyActive ? "Show all" : "Show only this branch"}
                onClick={(e) => {
                  e.stopPropagation();
                  setFocusedKey(node.key);
                  onChangeExcluded(toggleOnlyBranch(node, allLeafKeys, excludedKeys));
                }}
              >
                Only
              </button>
            )}

            <span class="graph-tree-count">{node.count.toLocaleString()}</span>
          </div>

          {hasChildren && isExpanded && (
            // biome-ignore lint/a11y/useSemanticElements: WAI-ARIA APG Tree View pattern requires <ul role="group"> for child branches
            <ul class="graph-tree-group" role="group">
              {renderNodes(node.children, level + 1, node.key)}
            </ul>
          )}
        </li>
      );
    });

  return (
    <section class="graph-tree-section" data-testid="graph-filter-tree" aria-label="Filter tree">
      <div class="graph-tree-head">
        <div class="graph-tree-head-top">
          <span class="explore-section-title" style={{ marginBottom: 0 }}>
            Filter tree
          </span>
          {showReset && (
            <button
              type="button"
              class="graph-tree-reset"
              data-testid="graph-tree-reset"
              onClick={handleReset}
            >
              Reset
            </button>
          )}
        </div>
        {truncatedNotice && <div class="graph-tree-truncation">{truncatedNotice}</div>}
        <input
          type="search"
          class="graph-tree-filter"
          placeholder="Filter folders…"
          aria-label="Filter folders"
          value={filterQuery}
          onInput={(e) => setFilterQuery(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && filterQuery !== "") {
              e.preventDefault();
              e.stopPropagation();
              setFilterQuery("");
            }
          }}
        />
      </div>

      {filteredRoots.length === 0 && isFiltering ? (
        <div class="graph-tree-empty">No folders match “{filterQuery.trim()}”.</div>
      ) : (
        <ul
          class="graph-tree"
          // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: WAI-ARIA APG Tree View pattern requires <ul role="tree">
          role="tree"
          aria-label="Folders and projects"
          aria-multiselectable="true"
        >
          {renderNodes(filteredRoots, 1, null)}
        </ul>
      )}
    </section>
  );
}
