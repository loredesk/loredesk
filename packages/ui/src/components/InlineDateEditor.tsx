import { useEffect, useRef, useState } from "preact/hooks";
import { formatApiError } from "../lib/api.js";
import { shortTaskId } from "../lib/format.js";
import {
  addIsoDays,
  extractTaskDueDate,
  resolveScheduleChip,
  type SchedulableDisplayItem,
  validateScheduleRangeInput,
} from "../lib/project-planning.js";

export interface InlineDateEditorProps {
  itemId: string;
  item: SchedulableDisplayItem;
  today: string;
  isContainer?: boolean;
  readOnly?: boolean;
  emptyLabel?: string;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (
    itemId: string,
    dates: { start_date: string | null; due_date: string | null },
  ) => Promise<void>;
}

function chipClassForVariant(variant: string): string {
  switch (variant) {
    case "overdue":
      return "date-chip is-overdue";
    case "today":
      return "date-chip is-today";
    case "derived":
      return "date-chip is-derived";
    case "empty":
      return "date-chip is-empty";
    default:
      return "date-chip";
  }
}

interface DatePopoverDialogProps {
  itemId: string;
  initialStart: string;
  initialDue: string;
  today: string;
  onClose: () => void;
  onSave: (
    itemId: string,
    dates: { start_date: string | null; due_date: string | null },
  ) => Promise<void>;
}

function DatePopoverDialog({
  itemId,
  initialStart,
  initialDue,
  today,
  onClose,
  onSave,
}: DatePopoverDialogProps) {
  const [draftStart, setDraftStart] = useState(initialStart);
  const [draftDue, setDraftDue] = useState(initialDue);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const startInputRef = useRef<HTMLInputElement>(null);
  const dueInputRef = useRef<HTMLInputElement>(null);

  const handleSave = async () => {
    const startVal = startInputRef.current ? startInputRef.current.value : draftStart;
    const dueVal = dueInputRef.current ? dueInputRef.current.value : draftDue;
    const err = validateScheduleRangeInput(startVal, dueVal);
    if (err) {
      setValidationError(err);
      return;
    }
    setValidationError(null);
    setSaving(true);
    try {
      await onSave(itemId, {
        start_date: startVal.trim() === "" ? null : startVal.trim(),
        due_date: dueVal.trim() === "" ? null : dueVal.trim(),
      });
      onClose();
    } catch (apiErr: unknown) {
      setValidationError(formatApiError(apiErr));
    } finally {
      setSaving(false);
    }
  };

  const handleClear = async () => {
    setValidationError(null);
    setSaving(true);
    try {
      await onSave(itemId, { start_date: null, due_date: null });
      onClose();
    } catch (apiErr: unknown) {
      setValidationError(formatApiError(apiErr));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      class="date-popover"
      role="dialog"
      aria-label={`Schedule for ${shortTaskId(itemId)}`}
      data-testid={`date-popover-${itemId}`}
    >
      <div class="space-between">
        <strong style={{ fontSize: "12px" }}>Schedule</strong>
        <span class="mono muted" style={{ fontSize: "11px" }}>
          {shortTaskId(itemId)}
        </span>
      </div>

      <div class="date-popover-grid">
        <label>
          Start date
          <input
            ref={startInputRef}
            type="date"
            value={draftStart}
            onInput={(e) => {
              setDraftStart(e.currentTarget.value);
              setValidationError(null);
            }}
            onChange={(e) => {
              setDraftStart(e.currentTarget.value);
              setValidationError(null);
            }}
            data-testid="date-editor-start"
          />
        </label>
        <label>
          Due date
          <input
            ref={dueInputRef}
            type="date"
            value={draftDue}
            onInput={(e) => {
              setDraftDue(e.currentTarget.value);
              setValidationError(null);
            }}
            onChange={(e) => {
              setDraftDue(e.currentTarget.value);
              setValidationError(null);
            }}
            data-testid="date-editor-due"
          />
        </label>
      </div>

      <div class="date-popover-quick">
        <span class="muted" style={{ fontSize: "11px" }}>
          Quick due:
        </span>
        <div class="row" style={{ gap: "4px" }}>
          <button
            type="button"
            class="btn btn-sm date-quick-btn"
            onClick={() => {
              setDraftDue(today);
              setValidationError(null);
            }}
            data-testid="date-quick-today"
          >
            Today
          </button>
          <button
            type="button"
            class="btn btn-sm date-quick-btn"
            onClick={() => {
              setDraftDue(addIsoDays(today, 3));
              setValidationError(null);
            }}
            data-testid="date-quick-3d"
          >
            +3d
          </button>
          <button
            type="button"
            class="btn btn-sm date-quick-btn"
            onClick={() => {
              setDraftDue(addIsoDays(today, 7));
              setValidationError(null);
            }}
            data-testid="date-quick-1w"
          >
            +1w
          </button>
        </div>
      </div>

      {validationError && (
        <div class="date-popover-error" role="alert" data-testid="date-editor-error">
          {validationError}
        </div>
      )}

      <div class="space-between">
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          disabled={saving}
          onClick={() => void handleClear()}
          data-testid="date-editor-clear"
        >
          Clear
        </button>
        <div class="row" style={{ gap: "6px" }}>
          <button
            type="button"
            class="btn btn-sm"
            disabled={saving}
            onClick={onClose}
            data-testid="date-editor-cancel"
          >
            Cancel
          </button>
          <button
            type="button"
            class="btn btn-primary btn-sm"
            disabled={saving}
            onClick={() => void handleSave()}
            data-testid="date-editor-save"
          >
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}

export function InlineDateEditor({
  itemId,
  item,
  today,
  isContainer = false,
  readOnly = false,
  emptyLabel,
  isOpen,
  onOpenChange,
  onSave,
}: InlineDateEditorProps) {
  const chip = resolveScheduleChip(item, today, { isContainer });
  const chipLabel = chip.variant === "empty" && emptyLabel ? emptyLabel : chip.label;
  const chipClass = chipClassForVariant(chip.variant);

  const initialStart = item.start_date ?? "";
  const initialDue = extractTaskDueDate(item) ?? "";

  const wrapRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const onDocMouseDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        onOpenChange(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onOpenChange(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDocMouseDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onDocMouseDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [isOpen, onOpenChange]);

  if (readOnly) {
    if (chip.variant === "empty") return null;
    return (
      <span class={chipClass} title={chip.title} data-testid={`date-chip-${itemId}`}>
        {chipLabel}
      </span>
    );
  }

  const closeAndReturnFocus = () => {
    onOpenChange(false);
    triggerRef.current?.focus();
  };

  return (
    <span class="date-editor-wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        class={chipClass}
        title={chip.title}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        data-testid={`date-chip-${itemId}`}
        onClick={(e) => {
          e.stopPropagation();
          onOpenChange(!isOpen);
        }}
      >
        {chipLabel}
      </button>

      {isOpen && (
        <DatePopoverDialog
          itemId={itemId}
          initialStart={initialStart}
          initialDue={initialDue}
          today={today}
          onClose={closeAndReturnFocus}
          onSave={onSave}
        />
      )}
    </span>
  );
}
