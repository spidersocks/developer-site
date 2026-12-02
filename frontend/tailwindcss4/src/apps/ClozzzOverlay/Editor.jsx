import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  assertBreakFieldsPersisted,
  assertLayoutPersisted,
  assertSoundFieldsPersisted,
  blankRoutine,
  clampBreakSec,
  clampCountdownSec,
  DEFAULT_BREAK_SEC,
  DEFAULT_INTRO_COUNTDOWN_SEC,
  exerciseNameError,
  formatDuration,
  hasSegmentGroups,
  newId,
  normalizeExerciseLayout,
  segmentTitleError,
  sessionTotalSec,
  slugify,
  SPACE_OPTIONS,
  toServerRoutine,
} from "./routines.js";
import {
  deleteRoutine,
  ensureLiveToken,
  fetchCatalog,
  reorderRoutines,
  saveRoutine,
} from "./api.js";
import { clearLastRoutineId } from "./Remote.jsx";
import RoutineSegmentsEditor from "./RoutineSegmentsEditor.jsx";
import "./editor.css";

const DURATION_STEP = 15;
/** Pre-stream countdown steppers: ±1 minute, floor ≥1 min. */
const COUNTDOWN_STEP_SEC = 60;

/** + always lands on a multiple of 5; 1 → 15; − by 15 floored at 1. */
export function stepDuration(current, delta) {
  const cur = Math.max(1, Math.round(Number(current) || 1));
  if (delta < 0) {
    return Math.max(1, cur - Math.abs(delta || DURATION_STEP));
  }
  if (cur <= 1) return 15;
  const stepped = cur + Math.abs(delta || DURATION_STEP);
  return Math.ceil(stepped / 5) * 5;
}

/** ±1 minute per press; floor ≥1 minute. */
export function stepCountdownMinutes(current, deltaMinutes) {
  const cur = clampCountdownSec(current, DEFAULT_INTRO_COUNTDOWN_SEC);
  const next = cur + Math.round(Number(deltaMinutes) || 0) * COUNTDOWN_STEP_SEC;
  return clampCountdownSec(next, DEFAULT_INTRO_COUNTDOWN_SEC);
}

function cloneCatalog(catalog) {
  return JSON.parse(JSON.stringify(catalog));
}

function cloneRoutine(routine) {
  return JSON.parse(JSON.stringify(routine));
}

/** Canonical snapshot of editable routine fields for unsaved-change checks. */
export function routineEditSnapshot(routine) {
  if (!routine) return "";
  const spaceSet = new Set(Array.isArray(routine.space) ? routine.space : []);
  const space = SPACE_OPTIONS.filter((opt) => spaceSet.has(opt));
  const segments = Array.isArray(routine.segments)
    ? routine.segments.map((s) => ({
        id: s.id,
        label: String(s.label ?? ""),
        durationSec: Math.max(1, Math.round(Number(s.durationSec) || 1)),
      }))
    : [];
  const exerciseLayout = hasSegmentGroups(routine)
    ? normalizeExerciseLayout(routine.exerciseLayout, segments)
    : undefined;
  return JSON.stringify({
    title: String(routine.title ?? ""),
    space,
    description: String(routine.description ?? ""),
    introCountdownEnabled: Boolean(routine.introCountdownEnabled),
    introCountdownSec: clampCountdownSec(
      routine.introCountdownSec,
      DEFAULT_INTRO_COUNTDOWN_SEC
    ),
    introCountdownMessage: String(routine.introCountdownMessage ?? ""),
    breaksEnabled: Boolean(routine.breaksEnabled),
    breakSec: clampBreakSec(routine.breakSec, DEFAULT_BREAK_SEC),
    timerSoundsEnabled:
      routine.timerSoundsEnabled === undefined
        ? true
        : Boolean(routine.timerSoundsEnabled),
    musicEnabled: Boolean(routine.musicEnabled),
    segments,
    ...(exerciseLayout ? { exerciseLayout } : {}),
  });
}

function formatLastEdited(iso) {
  if (!iso) return "Not saved yet";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "Not saved yet";
  return `Last edited ${d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })}`;
}

function formatMmSs(totalSec) {
  const sec = Math.max(0, Math.round(Number(totalSec) || 0));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function parseMmSs(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) return Math.max(1, Number(text));
  const match = text.match(/^(\d+)\s*:\s*(\d{1,2})$/);
  if (!match) return null;
  const minutes = Number(match[1]);
  const seconds = Number(match[2]);
  if (seconds > 59) return null;
  return Math.max(1, minutes * 60 + seconds);
}

function MoreIcon() {
  return (
    <svg className="ce-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path
        fill="currentColor"
        d="M3 8a1.25 1.25 0 1 1-2.5 0A1.25 1.25 0 0 1 3 8Zm6.25 0a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0ZM14.5 8a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0Z"
      />
    </svg>
  );
}

function ChevronDownIcon() {
  return (
    <svg className="ce-tools__chevron" viewBox="0 0 12 12" aria-hidden="true">
      <path
        fill="currentColor"
        d="M2.2 4.1a.75.75 0 0 1 1.06.02L6 6.78l2.74-2.66a.75.75 0 1 1 1.04 1.08l-3.26 3.16a.75.75 0 0 1-1.04 0L2.18 5.2a.75.75 0 0 1 .02-1.1Z"
      />
    </svg>
  );
}

function CopyIcon() {
  return (
    <svg className="ce-tools__item-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path
        fill="currentColor"
        d="M4 1.75A1.75 1.75 0 0 1 5.75 0h4.5A1.75 1.75 0 0 1 12 1.75V3h.25A1.75 1.75 0 0 1 14 4.75v8.5A1.75 1.75 0 0 1 12.25 15h-4.5A1.75 1.75 0 0 1 6 13.25V12H5.75A1.75 1.75 0 0 1 4 10.25v-8.5ZM5.75 1.5a.25.25 0 0 0-.25.25v8.5c0 .138.112.25.25.25H6V4.75A1.75 1.75 0 0 1 7.75 3H10.5V1.75a.25.25 0 0 0-.25-.25h-4.5ZM7.75 4.5a.25.25 0 0 0-.25.25v8.5c0 .138.112.25.25.25h4.5a.25.25 0 0 0 .25-.25v-8.5a.25.25 0 0 0-.25-.25h-4.5Z"
      />
    </svg>
  );
}

function OpenExternalIcon() {
  return (
    <svg className="ce-tools__item-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path
        fill="currentColor"
        d="M9.5 2a.5.5 0 0 0 0 1h2.793L6.146 9.146a.5.5 0 1 0 .708.708L13 3.707V6.5a.5.5 0 0 0 1 0v-4a.5.5 0 0 0-.5-.5h-4ZM3.5 4A1.5 1.5 0 0 0 2 5.5v7A1.5 1.5 0 0 0 3.5 14h7a1.5 1.5 0 0 0 1.5-1.5V9a.5.5 0 0 0-1 0v3.5a.5.5 0 0 1-.5.5h-7a.5.5 0 0 1-.5-.5v-7a.5.5 0 0 1 .5-.5H7a.5.5 0 0 0 0-1H3.5Z"
      />
    </svg>
  );
}

function ConfirmModal({ title, body, confirmLabel, danger, onConfirm, onCancel }) {
  useEffect(() => {
    function onKey(e) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    }
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onCancel]);

  return (
    <div className="ce-modal-backdrop ce-modal-backdrop--confirm" role="dialog" aria-modal="true">
      <div className="ce-modal">
        <h3>{title}</h3>
        <p>{body}</p>
        <div className="ce-modal__actions">
          <button type="button" className="ce-btn" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className={`ce-btn ${danger ? "ce-btn--danger" : "ce-btn--primary"}`}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * @param {"exercise" | "countdown"} [mode]
 *        exercise: ±15s snap-5 (floor 1s)
 *        countdown: ±1 minute (floor ≥1 min)
 */
function DurationField({
  value,
  onChange,
  onDirtyChange,
  ariaLabel,
  mode = "exercise",
}) {
  const isCountdown = mode === "countdown";
  const [draft, setDraft] = useState(formatMmSs(value));
  const [editing, setEditing] = useState(false);
  const onDirtyRef = useRef(onDirtyChange);
  onDirtyRef.current = onDirtyChange;

  useEffect(() => {
    if (!editing) setDraft(formatMmSs(value));
  }, [value, editing]);

  useEffect(
    () => () => {
      onDirtyRef.current?.(false);
    },
    []
  );

  function commit(raw = draft) {
    const parsed = parseMmSs(raw);
    setEditing(false);
    onDirtyRef.current?.(false);
    if (parsed == null) {
      setDraft(formatMmSs(value));
      return;
    }
    const next = isCountdown ? clampCountdownSec(parsed) : Math.max(1, parsed);
    onChange(next);
    setDraft(formatMmSs(next));
  }

  function nudge(signedStep) {
    if (isCountdown) {
      onChange(stepCountdownMinutes(value, signedStep > 0 ? 1 : -1));
      return;
    }
    onChange(stepDuration(value, signedStep));
  }

  const stepAmount = isCountdown ? COUNTDOWN_STEP_SEC : DURATION_STEP;

  return (
    <div className="ce-duration" role="group" aria-label={ariaLabel}>
      <button
        type="button"
        className="ce-duration__step"
        aria-label={isCountdown ? "Decrease by 1 minute" : "Decrease duration"}
        onClick={() => nudge(-stepAmount)}
      >
        −
      </button>
      {editing ? (
        <input
          className="ce-duration__input"
          value={draft}
          autoFocus
          inputMode="numeric"
          aria-label={ariaLabel}
          onChange={(e) => {
            const next = e.target.value;
            setDraft(next);
            onDirtyRef.current?.(next !== formatMmSs(value));
          }}
          onBlur={() => commit()}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit();
            }
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setEditing(false);
              setDraft(formatMmSs(value));
              onDirtyRef.current?.(false);
            }
            if (e.key === "ArrowUp") {
              e.preventDefault();
              nudge(stepAmount);
            }
            if (e.key === "ArrowDown") {
              e.preventDefault();
              nudge(-stepAmount);
            }
          }}
        />
      ) : (
        <button
          type="button"
          className="ce-duration__value"
          onClick={() => setEditing(true)}
          title="Click to type m:ss"
        >
          {formatMmSs(value)}
        </button>
      )}
      <button
        type="button"
        className="ce-duration__step"
        aria-label={isCountdown ? "Increase by 1 minute" : "Increase duration"}
        onClick={() => nudge(stepAmount)}
      >
        +
      </button>
    </div>
  );
}

function SpacePills({ value, onChange }) {
  const selected = Array.isArray(value) ? value : [];

  function toggle(option) {
    if (selected.includes(option)) {
      onChange(selected.filter((s) => s !== option));
    } else {
      onChange([...selected, option]);
    }
  }

  return (
    <div
      className="ce-space-pills"
      role="group"
      aria-label="Space — press all that apply"
    >
      {SPACE_OPTIONS.map((option) => {
        const on = selected.includes(option);
        return (
          <button
            key={option}
            type="button"
            className={`ce-space-pill${on ? " is-on" : ""}`}
            aria-pressed={on}
            onClick={() => toggle(option)}
          >
            {option}
          </button>
        );
      })}
    </div>
  );
}

function OverflowMenu({ open, onToggle, onClose, items }) {
  const rootRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    function onDoc(e) {
      if (!rootRef.current?.contains(e.target)) onClose();
    }
    function onKey(e) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    }
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, onClose]);

  return (
    <div className="ce-overflow" ref={rootRef}>
      <button
        type="button"
        className="ce-icon-btn"
        aria-label="More actions"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={onToggle}
      >
        <MoreIcon />
      </button>
      {open ? (
        <div className="ce-menu" role="menu">
          {items.map((item, idx) => {
            if (item.type === "separator") {
              return (
                <div
                  key={item.key || `sep-${idx}`}
                  className="ce-menu__sep"
                  role="separator"
                />
              );
            }
            if (item.type === "heading") {
              return (
                <div
                  key={item.key || `head-${idx}`}
                  className="ce-menu__heading"
                  role="presentation"
                >
                  {item.label}
                </div>
              );
            }
            return (
              <button
                key={item.key || `${item.label}-${idx}`}
                type="button"
                role="menuitem"
                className={`ce-menu__item${item.danger ? " is-danger" : ""}`}
                disabled={item.disabled}
                title={item.title}
                onClick={() => {
                  onClose();
                  item.onSelect();
                }}
              >
                {item.label}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

/** Microsoft-style Tools control — library header (top right). */
function ToolsMenu({ onCopyObs, onOpenRemote }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    function onDoc(e) {
      if (!rootRef.current?.contains(e.target)) setOpen(false);
    }
    function onKey(e) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className={`ce-tools${open ? " is-open" : ""}`} ref={rootRef}>
      <button
        type="button"
        className="ce-tools__btn"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span>Tools</span>
        <ChevronDownIcon />
      </button>
      {open ? (
        <div className="ce-tools__menu" role="menu">
          <button
            type="button"
            role="menuitem"
            className="ce-tools__item"
            onClick={() => {
              setOpen(false);
              onCopyObs();
            }}
          >
            <CopyIcon />
            <span>Copy OBS link</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="ce-tools__item"
            onClick={() => {
              setOpen(false);
              onOpenRemote();
            }}
          >
            <OpenExternalIcon />
            <span>Open remote</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

function EditRoutineModal({
  draft,
  busy,
  error,
  confirmOpen,
  onChange,
  onDurationFieldDirty,
  onRequestConfirm,
  onSave,
  onCancel,
}) {
  const titleRef = useRef(null);
  const segmentsInteractionActiveRef = useRef(false);

  const handleSegmentsInteractionChange = useCallback((active) => {
    segmentsInteractionActiveRef.current = Boolean(active);
  }, []);

  useEffect(() => {
    titleRef.current?.focus();
    titleRef.current?.select();
  }, []);

  useEffect(() => {
    function onKey(e) {
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !busy &&
        !confirmOpen &&
        !segmentsInteractionActiveRef.current
      ) {
        onCancel();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [busy, confirmOpen, onCancel]);

  function patchDraft(patch) {
    const next = { ...draft, ...patch };
    if (patch.title != null && draft.localOnly) {
      next.name = `${draft.id}-${slugify(patch.title)}`;
    }
    onChange(next);
  }

  const hasSegmentErrors = (draft.segments || []).some((seg) =>
    Boolean(exerciseNameError(seg.label))
  );
  const hasGroupTitleErrors = (draft.exerciseLayout || []).some(
    (node) => node?.type === "segment" && Boolean(segmentTitleError(node.title))
  );

  return (
    <div className="ce-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="ce-edit-title">
      <div className="ce-edit-dialog">
        <header className="ce-edit-dialog__head">
          <div className="ce-edit-dialog__titles">
            <label className="ce-field-label" htmlFor="ce-edit-title">
              Title
            </label>
            <input
              id="ce-edit-title"
              ref={titleRef}
              className="ce-edit-dialog__title-input"
              value={draft.title}
              onChange={(e) => patchDraft({ title: e.target.value })}
            />
          </div>
          {draft.localOnly ? <span className="ce-badge">Draft</span> : null}
        </header>

        <div className="ce-edit-dialog__body">
          <div className="ce-fields">
            <div className="ce-field">
              <span className="ce-field__label" id="ce-edit-space-label">
                Space
              </span>
              <SpacePills
                value={draft.space}
                onChange={(space) => patchDraft({ space })}
              />
              <span className="ce-field__hint">Press all that apply</span>
            </div>
            <div className="ce-field">
              <label htmlFor="ce-edit-description">Description</label>
              <textarea
                id="ce-edit-description"
                value={draft.description || ""}
                onChange={(e) => patchDraft({ description: e.target.value })}
              />
            </div>
          </div>

          <div className="ce-stream-opts" aria-label="Stream graphics">
            <div className="ce-toggle-block">
              <label className="ce-toggle">
                <input
                  type="checkbox"
                  checked={Boolean(draft.introCountdownEnabled)}
                  onChange={(e) =>
                    patchDraft({
                      introCountdownEnabled: e.target.checked,
                      introCountdownSec:
                        draft.introCountdownSec >= 60
                          ? draft.introCountdownSec
                          : DEFAULT_INTRO_COUNTDOWN_SEC,
                    })
                  }
                />
                <span className="ce-toggle__ui" aria-hidden="true" />
                <span className="ce-toggle__copy">
                  <span className="ce-toggle__title">Pre-stream countdown</span>
                  <span className="ce-toggle__hint">
                    Display a frozen countdown on OBS before the routine starts
                  </span>
                </span>
              </label>
              {draft.introCountdownEnabled ? (
                <div className="ce-toggle-block__expand ce-toggle-block__expand--intro">
                  <div className="ce-toggle-block__field">
                    <span className="ce-toggle-block__label">Duration</span>
                    <DurationField
                      mode="countdown"
                      value={
                        draft.introCountdownSec || DEFAULT_INTRO_COUNTDOWN_SEC
                      }
                      ariaLabel="Pre-stream countdown duration"
                      onDirtyChange={(dirty) =>
                        onDurationFieldDirty?.("intro", dirty)
                      }
                      onChange={(introCountdownSec) =>
                        patchDraft({
                          introCountdownSec:
                            clampCountdownSec(introCountdownSec),
                        })
                      }
                    />
                  </div>
                  <div className="ce-toggle-block__field ce-toggle-block__field--msg">
                    <label
                      className="ce-toggle-block__label"
                      htmlFor="ce-intro-msg"
                    >
                      Message
                    </label>
                    <input
                      id="ce-intro-msg"
                      className="ce-toggle-block__input"
                      value={draft.introCountdownMessage || ""}
                      placeholder="{Routine} begins in"
                      onChange={(e) =>
                        patchDraft({ introCountdownMessage: e.target.value })
                      }
                    />
                  </div>
                </div>
              ) : null}
            </div>

            <div className="ce-toggle-block">
              <label className="ce-toggle ce-toggle--compact">
                <input
                  type="checkbox"
                  checked={Boolean(draft.breaksEnabled)}
                  onChange={(e) =>
                    patchDraft({
                      breaksEnabled: e.target.checked,
                      breakSec:
                        draft.breakSec >= 1
                          ? draft.breakSec
                          : DEFAULT_BREAK_SEC,
                    })
                  }
                />
                <span className="ce-toggle__ui" aria-hidden="true" />
                <span className="ce-toggle__copy">
                  <span className="ce-toggle__title">Breaks between exercises</span>
                </span>
              </label>
              {draft.breaksEnabled ? (
                <div className="ce-toggle-block__expand">
                  <div className="ce-toggle-block__field">
                    <span className="ce-toggle-block__label">Duration</span>
                    <DurationField
                      value={draft.breakSec || DEFAULT_BREAK_SEC}
                      ariaLabel="Break duration between exercises"
                      onDirtyChange={(dirty) =>
                        onDurationFieldDirty?.("break", dirty)
                      }
                      onChange={(breakSec) =>
                        patchDraft({ breakSec: clampBreakSec(breakSec) })
                      }
                    />
                  </div>
                </div>
              ) : null}
            </div>
          </div>

          <div className="ce-stream-opts" aria-label="Sound options">
            <div className="ce-toggle-block">
              <label className="ce-toggle ce-toggle--compact">
                <input
                  type="checkbox"
                  checked={
                    draft.timerSoundsEnabled === undefined
                      ? true
                      : Boolean(draft.timerSoundsEnabled)
                  }
                  onChange={(e) =>
                    patchDraft({ timerSoundsEnabled: e.target.checked })
                  }
                />
                <span className="ce-toggle__ui" aria-hidden="true" />
                <span className="ce-toggle__copy">
                  <span className="ce-toggle__title">Timer sounds</span>
                </span>
              </label>
            </div>

            <div className="ce-toggle-block">
              <label className="ce-toggle ce-toggle--compact">
                <input
                  type="checkbox"
                  checked={Boolean(draft.musicEnabled)}
                  onChange={(e) =>
                    patchDraft({ musicEnabled: e.target.checked })
                  }
                />
                <span className="ce-toggle__ui" aria-hidden="true" />
                <span className="ce-toggle__copy">
                  <span className="ce-toggle__title">Ambient music</span>
                </span>
              </label>
            </div>
          </div>

          <RoutineSegmentsEditor
            draft={draft}
            onChangeDraft={onChange}
            onDurationFieldDirty={onDurationFieldDirty}
            onRequestConfirm={onRequestConfirm}
            onActiveInteractionChange={handleSegmentsInteractionChange}
            DurationField={DurationField}
            OverflowMenu={OverflowMenu}
          />
        </div>

        <footer className="ce-edit-dialog__foot">
          {error ? <p className="ce-edit-dialog__error">{error}</p> : null}
          <div className="ce-edit-dialog__actions">
            <button
              type="button"
              className="ce-btn"
              disabled={busy}
              onClick={onCancel}
            >
              Cancel
            </button>
            <button
              type="button"
              className="ce-btn ce-btn--primary"
              disabled={
                busy ||
                !draft.title.trim() ||
                hasSegmentErrors ||
                hasGroupTitleErrors
              }
              onClick={onSave}
            >
              {busy ? "Saving…" : "Save"}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}

const OPEN_DISPLAY_PATH = "/clozzz-overlay";
const REMOTE_HOME = "/clozzz-remote";

function openDisplayUrl() {
  if (typeof window === "undefined") return OPEN_DISPLAY_PATH;
  return `${window.location.origin}${OPEN_DISPLAY_PATH}`;
}

function openRemoteHome() {
  window.open(REMOTE_HOME, "_blank", "noopener,noreferrer");
}

export function makeDuplicate(source, existingRoutines) {
  const codes = blankRoutine(existingRoutines);
  const cloned = cloneRoutine(source);
  const idMap = new Map();
  const segments = (cloned.segments || []).map((s) => {
    const nextId = newId("seg");
    idMap.set(s.id, nextId);
    return { ...s, id: nextId };
  });
  let exerciseLayout;
  if (hasSegmentGroups(cloned)) {
    exerciseLayout = cloned.exerciseLayout
      .map((node) => {
        if (node?.type === "segment") {
          return {
            type: "segment",
            id: newId("grp"),
            title: node.title,
            exerciseIds: (node.exerciseIds || [])
              .map((oldId) => idMap.get(oldId))
              .filter(Boolean),
          };
        }
        if (node?.type === "exercise") {
          const mapped = idMap.get(node.id);
          return mapped ? { type: "exercise", id: mapped } : null;
        }
        return null;
      })
      .filter(Boolean);
  }
  const { exerciseLayout: _prevLayout, ...rest } = cloned;
  return {
    ...rest,
    id: codes.id,
    routineId: codes.routineId,
    name: `${codes.id}-${slugify(source.title)}-copy`,
    title: `${source.title} (copy)`,
    segments,
    ...(exerciseLayout ? { exerciseLayout } : {}),
    localOnly: true,
    insertAfterId: source.id,
    updatedAt: undefined,
  };
}

/**
 * If `insertedId` is not already immediately after `afterId`, return the full
 * ordered id list moving it there; otherwise return null (no reorder needed).
 */
export function computeInsertAfterOrder(routines, insertedId, afterId) {
  if (!Array.isArray(routines) || !insertedId || !afterId) return null;
  const needle = String(insertedId).trim().toLowerCase();
  const anchor = String(afterId).trim().toLowerCase();
  if (!needle || !anchor || needle === anchor) return null;
  const curIdx = routines.findIndex(
    (r) => String(r?.id || "").trim().toLowerCase() === needle
  );
  const sourceIdx = routines.findIndex(
    (r) => String(r?.id || "").trim().toLowerCase() === anchor
  );
  if (curIdx < 0 || sourceIdx < 0 || curIdx === sourceIdx + 1) return null;
  const ids = routines.map((r) => r.id);
  const [moved] = ids.splice(curIdx, 1);
  const nextAnchorIdx = ids.findIndex(
    (id) => String(id || "").trim().toLowerCase() === anchor
  );
  if (nextAnchorIdx < 0) return null;
  ids.splice(nextAnchorIdx + 1, 0, moved);
  return ids;
}

function formatWriteError(err, fallback) {
  if (err?.status === 401) {
    return "Editor locked — refresh and re-unlock to save changes.";
  }
  return err?.message || fallback;
}

export default function Editor({ initialCatalog }) {
  const [catalog, setCatalog] = useState(() => cloneCatalog(initialCatalog));
  const [editDraft, setEditDraft] = useState(null);
  const [editBaseline, setEditBaseline] = useState("");
  const [dirtyDurationFields, setDirtyDurationFields] = useState(
    () => new Set()
  );
  const [renamingId, setRenamingId] = useState(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [unsavedListChange, setUnsavedListChange] = useState(false);
  const [menuKey, setMenuKey] = useState(null);
  const [status, setStatus] = useState({ kind: "idle", text: "" });
  const [busy, setBusy] = useState(false);
  const [editError, setEditError] = useState("");
  const [confirm, setConfirm] = useState(null);
  const [toast, setToast] = useState("");
  const [draggingRoutine, setDraggingRoutine] = useState(null);
  const [overRoutine, setOverRoutine] = useState(null);
  const dragRoutine = useRef(null);
  const renameInputRef = useRef(null);

  const handleDurationFieldDirty = useCallback((key, dirty) => {
    setDirtyDurationFields((prev) => {
      const has = prev.has(key);
      if (dirty === has) return prev;
      const next = new Set(prev);
      if (dirty) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const isEditDirty =
    Boolean(editDraft) &&
    (Boolean(editDraft.localOnly) ||
      routineEditSnapshot(editDraft) !== editBaseline ||
      dirtyDurationFields.size > 0);
  const hasLocalDrafts = catalog.routines.some((r) => Boolean(r.localOnly));
  const isRenameDirty = Boolean(
    renamingId &&
      catalog.routines.some(
        (r) => r.id === renamingId && renameDraft !== r.title
      )
  );
  const hasUnsavedChanges =
    isEditDirty || hasLocalDrafts || isRenameDirty || unsavedListChange;

  useEffect(() => {
    ensureLiveToken({ force: true });
  }, []);

  useEffect(() => {
    if (!hasUnsavedChanges) return undefined;
    function onBeforeUnload(event) {
      event.preventDefault();
      // Required for Chromium/Safari to trigger the standard leave prompt.
      event.returnValue = "";
      return "";
    }
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [hasUnsavedChanges]);

  useEffect(() => {
    if (!toast) return undefined;
    const t = window.setTimeout(() => setToast(""), 2400);
    return () => window.clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    if (renamingId && renameInputRef.current) {
      renameInputRef.current.focus();
      renameInputRef.current.select();
    }
  }, [renamingId]);

  function openEdit(routine) {
    const cloned = cloneRoutine(routine);
    setEditDraft(cloned);
    setEditBaseline(routineEditSnapshot(cloned));
    setDirtyDurationFields(new Set());
    setEditError("");
    setMenuKey(null);
  }

  function closeEdit() {
    setEditDraft(null);
    setEditBaseline("");
    setDirtyDurationFields(new Set());
    setEditError("");
  }

  function beginRename(routine) {
    setRenamingId(routine.id);
    setRenameDraft(routine.title);
  }

  async function commitRename(routine) {
    const nextTitle = renameDraft.trim() || routine.title;
    setRenamingId(null);
    if (nextTitle === routine.title) return;

    const updated = {
      ...routine,
      title: nextTitle,
      ...(routine.localOnly
        ? { name: `${routine.id}-${slugify(nextTitle)}` }
        : {}),
    };
    setCatalog({
      ...catalog,
      routines: catalog.routines.map((r) => (r.id === routine.id ? updated : r)),
    });

    if (routine.localOnly) return;

    setUnsavedListChange(true);
    setBusy(true);
    try {
      const saved = await saveRoutine(toServerRoutine(updated));
      setCatalog(cloneCatalog(saved));
      setUnsavedListChange(false);
      setToast("Saved");
    } catch (err) {
      setStatus({ kind: "err", text: formatWriteError(err, "Rename failed") });
    } finally {
      setBusy(false);
    }
  }

  async function saveEdit() {
    if (!editDraft) return;
    const firstGroupErr = (editDraft.exerciseLayout || [])
      .filter((n) => n?.type === "segment")
      .map((n) => segmentTitleError(n.title))
      .find(Boolean);
    if (firstGroupErr) {
      setEditError(firstGroupErr);
      return;
    }
    const firstSegErr = (editDraft.segments || [])
      .map((s) => exerciseNameError(s.label))
      .find(Boolean);
    if (firstSegErr) {
      setEditError(firstSegErr);
      return;
    }
    setBusy(true);
    setEditError("");
    try {
      const afterId = editDraft.insertAfterId || undefined;
      const payload = {
        ...editDraft,
        title: editDraft.title.trim() || editDraft.title,
        localOnly: undefined,
        insertAfterId: undefined,
      };
      const sent = toServerRoutine(payload);
      let saved = await saveRoutine(sent, { afterId });
      assertBreakFieldsPersisted(sent, saved);
      assertSoundFieldsPersisted(sent, saved);
      assertLayoutPersisted(sent, saved);
      if (afterId) {
        const reorderedIds = computeInsertAfterOrder(
          saved.routines,
          sent.id,
          afterId
        );
        if (reorderedIds) {
          saved = await reorderRoutines(reorderedIds);
        }
      }
      setCatalog(cloneCatalog(saved));
      setUnsavedListChange(false);
      closeEdit();
      setStatus({ kind: "ok", text: "Saved" });
      setToast("Saved");
    } catch (err) {
      setEditError(formatWriteError(err, "Save failed"));
    } finally {
      setBusy(false);
    }
  }

  function handleNew() {
    openEdit(blankRoutine(catalog.routines));
  }

  function handleDuplicate(routine) {
    openEdit(makeDuplicate(routine, catalog.routines));
  }

  function requestDelete(routine) {
    setConfirm({
      title: "Delete routine?",
      body: routine.localOnly
        ? `Remove draft “${routine.title}”? It was never saved.`
        : `Delete “${routine.title}”?`,
      confirmLabel: "Delete",
      danger: true,
      run: async () => {
        setConfirm(null);
        if (routine.localOnly) {
          setCatalog({
            ...catalog,
            routines: catalog.routines.filter((r) => r.id !== routine.id),
          });
          if (editDraft?.id === routine.id) closeEdit();
          setToast("Draft discarded");
          return;
        }
        setBusy(true);
        try {
          const saved = await deleteRoutine(routine.id);
          clearLastRoutineId([routine.id, routine.name, routine.routineId]);
          setCatalog(cloneCatalog(saved));
          setUnsavedListChange(false);
          if (editDraft?.id === routine.id) closeEdit();
          setToast("Deleted");
        } catch (err) {
          setStatus({ kind: "err", text: formatWriteError(err, "Delete failed") });
        } finally {
          setBusy(false);
        }
      },
    });
  }

  async function onRoutineDrop(targetId) {
    const fromId = dragRoutine.current;
    dragRoutine.current = null;
    setDraggingRoutine(null);
    setOverRoutine(null);
    if (!fromId || fromId === targetId) return;

    const ids = catalog.routines.map((r) => r.id);
    const from = ids.indexOf(fromId);
    const to = ids.indexOf(targetId);
    if (from < 0 || to < 0) return;
    ids.splice(to, 0, ids.splice(from, 1)[0]);
    const byId = Object.fromEntries(catalog.routines.map((r) => [r.id, r]));
    const nextLocal = { ...catalog, routines: ids.map((id) => byId[id]) };
    setCatalog(nextLocal);

    const serverIds = ids.filter((id) => !byId[id].localOnly);
    if (
      serverIds.length !== catalog.routines.filter((r) => !r.localOnly).length
    ) {
      return;
    }
    setUnsavedListChange(true);
    setBusy(true);
    try {
      const saved = await reorderRoutines(serverIds);
      const locals = nextLocal.routines.filter((r) => r.localOnly);
      setCatalog({
        ...saved,
        routines: [
          ...saved.routines,
          ...locals.filter((l) => !saved.routines.some((s) => s.id === l.id)),
        ],
      });
      setUnsavedListChange(false);
    } catch (err) {
      setStatus({ kind: "err", text: formatWriteError(err, "Reorder failed") });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="clozzz-editor">
      <div className="clozzz-editor__shell">
        <header className="clozzz-editor__top">
          <div className="clozzz-editor__brand">
            <img src="/clozzz/clozzz-logo.png" alt="" width="32" height="32" />
            <h1>Evening exercise routines</h1>
          </div>
          <div className="clozzz-editor__top-actions">
            <ToolsMenu
              onCopyObs={async () => {
                const url = openDisplayUrl();
                try {
                  await navigator.clipboard.writeText(url);
                  setToast("OBS display URL copied");
                } catch {
                  window.prompt("Copy OBS display URL", url);
                }
              }}
              onOpenRemote={openRemoteHome}
            />
          </div>
          {status.text ? (
            <div
              className={`clozzz-editor__status${
                status.kind === "ok"
                  ? " clozzz-editor__status--ok"
                  : status.kind === "err"
                    ? " clozzz-editor__status--err"
                    : ""
              }`}
            >
              {status.text}
            </div>
          ) : null}
        </header>

        <ul className="ce-list">
          {catalog.routines.map((routine) => {
            const renaming = renamingId === routine.id;
            const renameChars = Math.max(renameDraft.length, 1);
            return (
              <li
                key={routine.id}
                className={`ce-item${
                  draggingRoutine === routine.id ? " is-dragging" : ""
                }${
                  overRoutine === routine.id && draggingRoutine !== routine.id
                    ? " is-drag-over"
                    : ""
                }`}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (draggingRoutine && draggingRoutine !== routine.id) {
                    setOverRoutine(routine.id);
                  }
                }}
                onDragLeave={() => {
                  if (overRoutine === routine.id) setOverRoutine(null);
                }}
                onDrop={() => onRoutineDrop(routine.id)}
              >
                <div className="ce-item__row">
                  <button
                    type="button"
                    className="ce-drag-handle"
                    title="Drag to reorder"
                    draggable
                    onDragStart={(e) => {
                      e.stopPropagation();
                      dragRoutine.current = routine.id;
                      setDraggingRoutine(routine.id);
                    }}
                    onDragEnd={() => {
                      dragRoutine.current = null;
                      setDraggingRoutine(null);
                      setOverRoutine(null);
                    }}
                    aria-label={`Reorder ${routine.title}`}
                  >
                    ⋮⋮
                  </button>
                  <div className="ce-item__main">
                    {renaming ? (
                      <input
                        ref={renameInputRef}
                        className="ce-item__rename"
                        value={renameDraft}
                        size={renameChars}
                        style={{ width: `calc(${renameChars}ch + 0.8rem)` }}
                        aria-label="Routine title"
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onBlur={() => commitRename(routine)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            commitRename(routine);
                          }
                          if (e.key === "Escape") {
                            e.preventDefault();
                            setRenamingId(null);
                            setRenameDraft(routine.title);
                          }
                        }}
                      />
                    ) : (
                      <p
                        className="ce-item__title"
                        title="Double-click to rename"
                        onDoubleClick={(e) => {
                          e.preventDefault();
                          beginRename(routine);
                        }}
                      >
                        {routine.title}
                      </p>
                    )}
                    <p className="ce-item__meta">
                      {routine.segments.length} exercises ·{" "}
                      {formatDuration(sessionTotalSec(routine))} ·{" "}
                      {routine.localOnly
                        ? "Not saved yet"
                        : formatLastEdited(routine.updatedAt)}
                    </p>
                  </div>
                  <div className="ce-item__actions">
                    <OverflowMenu
                      open={menuKey === `routine:${routine.id}`}
                      onToggle={() =>
                        setMenuKey((k) =>
                          k === `routine:${routine.id}`
                            ? null
                            : `routine:${routine.id}`
                        )
                      }
                      onClose={() => setMenuKey(null)}
                      items={[
                        {
                          label: "Edit",
                          disabled: busy || !!editDraft,
                          onSelect: () => openEdit(routine),
                        },
                        {
                          label: "Duplicate",
                          disabled: busy || !!editDraft,
                          onSelect: () => handleDuplicate(routine),
                        },
                        {
                          label: "Delete",
                          danger: true,
                          disabled: busy || !!editDraft,
                          onSelect: () => requestDelete(routine),
                        },
                      ]}
                    />
                  </div>
                </div>
              </li>
            );
          })}
          <li className="ce-add-row ce-add-row--list">
            <button
              type="button"
              className="ce-add-row__btn"
              disabled={busy || !!editDraft}
              onClick={handleNew}
            >
              <span className="ce-add-row__plus" aria-hidden="true">
                +
              </span>
              Add new routine
            </button>
          </li>
        </ul>

      </div>

      {editDraft ? (
        <EditRoutineModal
          draft={editDraft}
          busy={busy}
          error={editError}
          confirmOpen={Boolean(confirm)}
          onChange={setEditDraft}
          onDurationFieldDirty={handleDurationFieldDirty}
          onRequestConfirm={(spec) =>
            setConfirm({
              ...spec,
              run: () => {
                setConfirm(null);
                spec.run();
              },
            })
          }
          onSave={saveEdit}
          onCancel={closeEdit}
        />
      ) : null}

      {confirm ? (
        <ConfirmModal
          title={confirm.title}
          body={confirm.body}
          confirmLabel={confirm.confirmLabel}
          danger={confirm.danger}
          onCancel={() => setConfirm(null)}
          onConfirm={confirm.run}
        />
      ) : null}

      {toast ? <div className="ce-toast">{toast}</div> : null}
    </div>
  );
}

export async function loadEditorCatalog(fallback) {
  try {
    return await fetchCatalog();
  } catch {
    return cloneCatalog(fallback);
  }
}
