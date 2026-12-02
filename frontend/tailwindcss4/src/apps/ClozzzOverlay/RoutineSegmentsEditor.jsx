import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DragDropProvider,
  DragOverlay,
  PointerSensor,
  useDraggable,
  useDroppable,
} from "@dnd-kit/react";
import {
  applyLayoutChange,
  exerciseNameError,
  formatDuration,
  getEffectiveLayout,
  hasSegmentGroups,
  segmentSubtotalSec,
  segmentTitleError,
  sessionTotalSec,
} from "./routines.js";
import {
  addExerciseInLayout,
  addSegmentGroup,
  applyDropSlot,
  buildKeyboardDropSlots,
  canDeleteSegmentGroup,
  deleteSegmentGroup,
  duplicateExerciseInLayout,
  duplicateSegmentGroup,
  isNoOpDropSlot,
  moveExerciseToTarget,
  moveNodeInContainer,
  removeExerciseFromLayout,
  renameSegmentGroup,
  ungroupSegmentGroup,
} from "./segmentLayout.js";

function ChevronRightIcon({ expanded }) {
  return (
    <svg
      className={`ce-group__chevron-icon${expanded ? " is-expanded" : ""}`}
      viewBox="0 0 12 12"
      aria-hidden="true"
    >
      <path
        fill="currentColor"
        d="M4.2 2.2a.75.75 0 0 1 1.06 0l3.25 3.27a.75.75 0 0 1 0 1.06L5.26 9.8a.75.75 0 1 1-1.06-1.06L6.92 6 4.2 3.26a.75.75 0 0 1 0-1.06Z"
      />
    </svg>
  );
}

function DropLine({ nested = false }) {
  return (
    <div
      className={`ce-drop-line${nested ? " ce-drop-line--nested" : ""}`}
      aria-hidden="true"
    />
  );
}

function formatCountLabel(count) {
  return count === 1 ? "1 exercise" : `${count} exercises`;
}

function formatMmSsShort(totalSec) {
  const sec = Math.max(0, Math.round(Number(totalSec) || 0));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function sameDropSlot(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.container === b.container &&
    a.index === b.index &&
    (a.groupId || null) === (b.groupId || null) &&
    Boolean(a.collapsedTarget) === Boolean(b.collapsedTarget)
  );
}

function resolvePointerDropSlot(event, layout, collapsedGroupIds, activeDrag) {
  const target = event?.operation?.target;
  if (!target || !activeDrag) return null;
  const data = target.data;
  if (!data || !data.dropKind) return null;

  const rect = target.element?.getBoundingClientRect?.();
  const pointerY = event.operation?.position?.current?.y;
  const ratio =
    rect && rect.height > 0 && Number.isFinite(pointerY)
      ? Math.max(0, Math.min(1, (pointerY - rect.top) / rect.height))
      : 0.5;

  if (activeDrag.kind === "segment") {
    if (data.dropKind === "root-exercise") {
      return {
        container: "root",
        index: ratio < 0.5 ? data.rootIndex : data.rootIndex + 1,
      };
    }
    if (data.dropKind === "segment-card") {
      if (data.groupId === activeDrag.id) return null;
      return {
        container: "root",
        index: ratio < 0.5 ? data.rootIndex : data.rootIndex + 1,
      };
    }
    if (data.dropKind === "root-end") {
      return { container: "root", index: layout.length };
    }
    return null;
  }

  // Exercise drag
  if (data.dropKind === "root-exercise") {
    if (data.exerciseId === activeDrag.id) return null;
    return {
      container: "root",
      index: ratio < 0.5 ? data.rootIndex : data.rootIndex + 1,
    };
  }
  if (data.dropKind === "segment-head") {
    const isCollapsed = collapsedGroupIds.has(data.groupId);
    if (isCollapsed) {
      if (ratio < 0.25) return { container: "root", index: data.rootIndex };
      if (ratio > 0.75) return { container: "root", index: data.rootIndex + 1 };
      return {
        container: "group",
        groupId: data.groupId,
        index: data.exerciseCount,
        collapsedTarget: true,
      };
    }
    if (ratio < 0.35) return { container: "root", index: data.rootIndex };
    return { container: "group", groupId: data.groupId, index: 0 };
  }
  if (data.dropKind === "group-exercise") {
    if (data.exerciseId === activeDrag.id) return null;
    return {
      container: "group",
      groupId: data.groupId,
      index: ratio < 0.5 ? data.childIndex : data.childIndex + 1,
    };
  }
  if (data.dropKind === "segment-empty") {
    return { container: "group", groupId: data.groupId, index: 0 };
  }
  if (data.dropKind === "segment-foot") {
    if (ratio > 0.55) {
      return { container: "root", index: data.rootIndex + 1 };
    }
    return {
      container: "group",
      groupId: data.groupId,
      index: data.exerciseCount,
    };
  }
  if (data.dropKind === "root-end") {
    return { container: "root", index: layout.length };
  }
  return null;
}

function ExerciseRow(props) {
  const {
    seg,
    groupId,
    indexInContainer,
    containerLength,
    rootIndex,
    allSegmentGroups,
    totalExercises,
    error,
    menuOpen,
    onToggleMenu,
    onCloseMenu,
    onUpdate,
    onDuplicate,
    onRemove,
    onMoveInContainer,
    onMoveToTarget,
    onDurationFieldDirty,
    onKeyboardHandleKeyDown,
    isKeyboardDragged,
    registerRef,
    DurationField,
    OverflowMenu,
  } = props;
  const isRoot = !groupId;
  const errId = error ? `ce-seg-err-${seg.id}` : undefined;

  const {
    ref: dragRef,
    handleRef,
    isDragging,
  } = useDraggable({
    id: `ex:${seg.id}`,
    type: "exercise",
    data: { kind: "exercise", id: seg.id, groupId: groupId || null },
  });

  const { ref: dropRef } = useDroppable({
    id: `drop:ex:${seg.id}`,
    accept: isRoot ? ["exercise", "segment"] : ["exercise"],
    data: isRoot
      ? { dropKind: "root-exercise", rootIndex, exerciseId: seg.id }
      : {
          dropKind: "group-exercise",
          groupId,
          childIndex: indexInContainer,
          exerciseId: seg.id,
        },
  });

  const setCombinedRef = useCallback(
    (node) => {
      dragRef(node);
      dropRef(node);
    },
    [dragRef, dropRef]
  );

  const setHandleCombinedRef = useCallback(
    (node) => {
      handleRef(node);
      registerRef(`handle:ex:${seg.id}`, node);
    },
    [handleRef, registerRef, seg.id]
  );

  const menuItems = useMemo(() => {
    const items = [
      {
        label: "Duplicate",
        onSelect: () => onDuplicate(seg.id),
      },
      {
        label: "Move up",
        disabled: indexInContainer <= 0,
        onSelect: () => onMoveInContainer("exercise", seg.id, -1),
      },
      {
        label: "Move down",
        disabled: indexInContainer >= containerLength - 1,
        onSelect: () => onMoveInContainer("exercise", seg.id, 1),
      },
    ];

    if (allSegmentGroups.length > 0) {
      const moveTargets = allSegmentGroups
        .filter((g) => g.id !== groupId)
        .map((g) => ({
          label: g.title.trim() || "Untitled segment",
          onSelect: () => onMoveToTarget(seg.id, g.id),
        }));
      if (groupId) {
        moveTargets.push({
          label: "Ungrouped",
          onSelect: () => onMoveToTarget(seg.id, null),
        });
      }
      if (moveTargets.length > 0) {
        items.push({ type: "separator", key: "sep-move" });
        items.push({ type: "heading", label: "Move to", key: "head-move" });
        for (const t of moveTargets) items.push(t);
      }
    }

    items.push({ type: "separator", key: "sep-del" });
    items.push({
      label: "Delete",
      danger: true,
      disabled: totalExercises <= 1,
      title:
        totalExercises <= 1
          ? "A routine needs at least one exercise"
          : undefined,
      onSelect: () => onRemove(seg.id),
    });
    return items;
  }, [
    allSegmentGroups,
    containerLength,
    groupId,
    indexInContainer,
    onDuplicate,
    onMoveInContainer,
    onMoveToTarget,
    onRemove,
    seg.id,
    totalExercises,
  ]);

  const draggingNow = isDragging || isKeyboardDragged;

  return (
    <li
      ref={setCombinedRef}
      className={`ce-segment${draggingNow ? " is-dragging" : ""}${
        isKeyboardDragged ? " is-kbd-dragging" : ""
      }`}
      data-exercise-id={seg.id}
    >
      <button
        ref={setHandleCombinedRef}
        type="button"
        className="ce-drag-handle"
        aria-label={`Reorder ${seg.label || "exercise"}`}
        aria-roledescription="sortable"
        onKeyDown={(e) => onKeyboardHandleKeyDown(e, "exercise", seg.id)}
      >
        ⋮⋮
      </button>
      <div className="ce-segment__name-wrap">
        <input
          ref={(el) => registerRef(`ex:${seg.id}`, el)}
          className={`ce-segment__name${error ? " is-invalid" : ""}`}
          aria-label="Exercise name"
          aria-invalid={error ? "true" : undefined}
          aria-describedby={errId}
          value={seg.label}
          onChange={(e) => onUpdate(seg.id, { label: e.target.value })}
        />
        {error ? (
          <p id={errId} className="ce-segment__error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
      <DurationField
        value={seg.durationSec}
        ariaLabel={`Duration for ${seg.label}`}
        onDirtyChange={(dirty) => onDurationFieldDirty?.(`seg:${seg.id}`, dirty)}
        onChange={(durationSec) => onUpdate(seg.id, { durationSec })}
      />
      <OverflowMenu
        open={menuOpen}
        onToggle={onToggleMenu}
        onClose={onCloseMenu}
        items={menuItems}
      />
    </li>
  );
}

function EmptyGroupDropZone({ groupId, isTarget, onAddExercise }) {
  const { ref } = useDroppable({
    id: `drop:seg-empty:${groupId}`,
    accept: ["exercise"],
    data: { dropKind: "segment-empty", groupId },
  });

  return (
    <div
      ref={ref}
      className={`ce-group__empty${isTarget ? " is-drop-target" : ""}`}
    >
      <span>Drag exercises here or</span>
      <button
        type="button"
        className="ce-group__empty-btn"
        onClick={() => onAddExercise(groupId)}
      >
        + Add exercise
      </button>
    </div>
  );
}

function GroupFooterDropZone({
  groupId,
  rootIndex,
  exerciseCount,
  onAddExercise,
}) {
  const { ref } = useDroppable({
    id: `drop:seg-foot:${groupId}`,
    accept: ["exercise"],
    data: {
      dropKind: "segment-foot",
      rootIndex,
      groupId,
      exerciseCount,
    },
  });

  return (
    <div ref={ref} className="ce-group__foot">
      <button
        type="button"
        className="ce-group__add-btn"
        onClick={() => onAddExercise(groupId)}
      >
        <span className="ce-add-row__plus" aria-hidden="true">
          +
        </span>
        Add exercise
      </button>
    </div>
  );
}

function SegmentGroupCard({
  group,
  rootIndex,
  rootLength,
  exercisesById,
  allSegmentGroups,
  totalExercises,
  collapsed,
  canDelete,
  titleError,
  childErrors,
  dropSlot,
  activeDrag,
  isKeyboardDragged,
  menuKey,
  setMenuKey,
  onToggleCollapse,
  onExpandAndFocusError,
  onRenameGroup,
  onAddExercise,
  onDuplicateGroup,
  onMoveGroup,
  onUngroup,
  onDeleteGroup,
  onUpdateExercise,
  onDuplicateExercise,
  onRemoveExercise,
  onMoveInContainer,
  onMoveToTarget,
  onDurationFieldDirty,
  onKeyboardHandleKeyDown,
  registerRef,
  DurationField,
  OverflowMenu,
}) {
  const preFocusTitleRef = useRef(group.title);
  const bodyId = `ce-group-body-${group.id}`;
  const errId = titleError ? `ce-group-err-${group.id}` : undefined;
  const subtotalSec = segmentSubtotalSec(group, exercisesById);
  const count = group.exerciseIds.length;

  const {
    ref: dragRef,
    handleRef,
    isDragging,
  } = useDraggable({
    id: `seg:${group.id}`,
    type: "segment",
    data: { kind: "segment", id: group.id },
  });

  const { ref: cardDropRef } = useDroppable({
    id: `drop:seg-card:${group.id}`,
    accept: ["segment"],
    data: { dropKind: "segment-card", rootIndex, groupId: group.id },
  });

  const { ref: headDropRef } = useDroppable({
    id: `drop:seg-head:${group.id}`,
    accept: ["exercise"],
    data: {
      dropKind: "segment-head",
      rootIndex,
      groupId: group.id,
      exerciseCount: count,
    },
  });

  const setCardRef = useCallback(
    (node) => {
      dragRef(node);
      cardDropRef(node);
    },
    [dragRef, cardDropRef]
  );

  const setHandleRef = useCallback(
    (node) => {
      handleRef(node);
      registerRef(`handle:grp:${group.id}`, node);
    },
    [handleRef, registerRef, group.id]
  );

  const childErrorIds = useMemo(
    () => group.exerciseIds.filter((id) => Boolean(childErrors[id])),
    [group.exerciseIds, childErrors]
  );
  const hiddenIssueCount = collapsed ? childErrorIds.length : 0;

  const activeGroupTarget =
    dropSlot?.container === "group" && dropSlot.groupId === group.id;

  const draggingNow = isDragging || isKeyboardDragged;

  const groupMenuItems = useMemo(
    () => [
      {
        label: "Add exercise",
        onSelect: () => onAddExercise(group.id),
      },
      {
        label: "Duplicate segment",
        onSelect: () => onDuplicateGroup(group.id),
      },
      { type: "separator", key: "sep-move" },
      {
        label: "Move up",
        disabled: rootIndex <= 0,
        onSelect: () => onMoveGroup(group.id, -1),
      },
      {
        label: "Move down",
        disabled: rootIndex >= rootLength - 1,
        onSelect: () => onMoveGroup(group.id, 1),
      },
      { type: "separator", key: "sep-ungroup" },
      {
        label: "Ungroup exercises",
        onSelect: () => onUngroup(group.id),
      },
      {
        label: "Delete segment",
        danger: true,
        disabled: !canDelete,
        title: !canDelete
          ? "A routine needs at least one exercise"
          : undefined,
        onSelect: () => onDeleteGroup(group),
      },
    ],
    [
      canDelete,
      group,
      onAddExercise,
      onDeleteGroup,
      onDuplicateGroup,
      onMoveGroup,
      onUngroup,
      rootIndex,
      rootLength,
    ]
  );

  const showNestedDropAt = (idx) =>
    activeGroupTarget &&
    !dropSlot.collapsedTarget &&
    count > 0 &&
    dropSlot.index === idx;

  return (
    <li
      ref={setCardRef}
      className={`ce-group${draggingNow ? " is-dragging" : ""}${
        isKeyboardDragged ? " is-kbd-dragging" : ""
      }${activeGroupTarget ? " is-drop-target" : ""}${
        hiddenIssueCount > 0 || titleError ? " has-error" : ""
      }${collapsed ? " is-collapsed" : ""}`}
      data-group-id={group.id}
    >
      <div ref={headDropRef} className="ce-group__head">
        <button
          ref={setHandleRef}
          type="button"
          className="ce-drag-handle"
          aria-label={`Reorder segment ${group.title.trim() || "Untitled segment"}`}
          aria-roledescription="sortable"
          onKeyDown={(e) => onKeyboardHandleKeyDown(e, "segment", group.id)}
        >
          ⋮⋮
        </button>
        <button
          type="button"
          className="ce-group__toggle"
          aria-expanded={!collapsed}
          aria-controls={bodyId}
          aria-label={
            collapsed
              ? `Expand ${group.title.trim() || "segment"}`
              : `Collapse ${group.title.trim() || "segment"}`
          }
          onClick={() => onToggleCollapse(group.id)}
        >
          <ChevronRightIcon expanded={!collapsed} />
        </button>
        <input
          ref={(el) => registerRef(`grp:${group.id}`, el)}
          className={`ce-group__title${titleError ? " is-invalid" : ""}`}
          aria-label="Segment name"
          aria-invalid={titleError ? "true" : undefined}
          aria-describedby={errId}
          placeholder="Segment name"
          value={group.title}
          onFocus={() => {
            preFocusTitleRef.current = group.title;
          }}
          onChange={(e) => onRenameGroup(group.id, e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              e.currentTarget.blur();
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              onRenameGroup(group.id, preFocusTitleRef.current);
              e.currentTarget.blur();
            }
          }}
        />
        <div className="ce-group__meta-wrap">
          {hiddenIssueCount > 0 ? (
            <button
              type="button"
              className="ce-group__issue-pill"
              onClick={() => onExpandAndFocusError(group.id, childErrorIds[0])}
            >
              {hiddenIssueCount === 1
                ? "1 issue"
                : `${hiddenIssueCount} issues`}
            </button>
          ) : null}
          <button
            type="button"
            className="ce-group__summary"
            onClick={() => onToggleCollapse(group.id)}
            title={collapsed ? "Expand segment" : "Collapse segment"}
          >
            {count} · {formatDuration(subtotalSec)}
          </button>
        </div>
        <OverflowMenu
          open={menuKey === `grp:${group.id}`}
          onToggle={() =>
            setMenuKey((k) => (k === `grp:${group.id}` ? null : `grp:${group.id}`))
          }
          onClose={() => setMenuKey(null)}
          items={groupMenuItems}
        />
      </div>

      {titleError ? (
        <p id={errId} className="ce-group__error" role="alert">
          {titleError}
        </p>
      ) : null}

      {!collapsed ? (
        <div id={bodyId} className="ce-group__body">
          {count === 0 ? (
            <EmptyGroupDropZone
              groupId={group.id}
              isTarget={Boolean(activeGroupTarget)}
              onAddExercise={onAddExercise}
            />
          ) : (
            <>
              <ul className="ce-group__list">
                {group.exerciseIds.map((exId, childIdx) => {
                  const seg = exercisesById.get(exId);
                  if (!seg) return null;
                  return (
                    <React.Fragment key={seg.id}>
                      {showNestedDropAt(childIdx) ? <DropLine nested /> : null}
                      <ExerciseRow
                        seg={seg}
                        groupId={group.id}
                        indexInContainer={childIdx}
                        containerLength={count}
                        rootIndex={rootIndex}
                        allSegmentGroups={allSegmentGroups}
                        totalExercises={totalExercises}
                        error={childErrors[seg.id]}
                        menuOpen={menuKey === `ex:${seg.id}`}
                        onToggleMenu={() =>
                          setMenuKey((k) =>
                            k === `ex:${seg.id}` ? null : `ex:${seg.id}`
                          )
                        }
                        onCloseMenu={() => setMenuKey(null)}
                        onUpdate={onUpdateExercise}
                        onDuplicate={onDuplicateExercise}
                        onRemove={onRemoveExercise}
                        onMoveInContainer={onMoveInContainer}
                        onMoveToTarget={onMoveToTarget}
                        onDurationFieldDirty={onDurationFieldDirty}
                        onKeyboardHandleKeyDown={onKeyboardHandleKeyDown}
                        isKeyboardDragged={
                          activeDrag?.mode === "keyboard" &&
                          activeDrag.kind === "exercise" &&
                          activeDrag.id === seg.id
                        }
                        registerRef={registerRef}
                        DurationField={DurationField}
                        OverflowMenu={OverflowMenu}
                      />
                    </React.Fragment>
                  );
                })}
                {showNestedDropAt(count) ? <DropLine nested /> : null}
              </ul>
              <GroupFooterDropZone
                groupId={group.id}
                rootIndex={rootIndex}
                exerciseCount={count}
                onAddExercise={onAddExercise}
              />
            </>
          )}
        </div>
      ) : null}
    </li>
  );
}

function RootBottomActions({ onAddExercise, onAddSegment }) {
  const { ref } = useDroppable({
    id: "drop:root-end",
    accept: ["exercise", "segment"],
    data: { dropKind: "root-end" },
  });

  return (
    <li ref={ref} className="ce-add-row ce-add-row--split">
      <button
        type="button"
        className="ce-add-row__btn"
        onClick={onAddExercise}
      >
        <span className="ce-add-row__plus" aria-hidden="true">
          +
        </span>
        Add exercise
      </button>
      <button
        type="button"
        className="ce-add-row__btn ce-add-row__btn--segment"
        onClick={onAddSegment}
      >
        <span className="ce-add-row__plus" aria-hidden="true">
          +
        </span>
        Add segment
      </button>
    </li>
  );
}

const SENSORS = [PointerSensor];

export default function RoutineSegmentsEditor({
  draft,
  onChangeDraft,
  onDurationFieldDirty,
  onRequestConfirm,
  onActiveInteractionChange,
  DurationField,
  OverflowMenu,
}) {
  const [menuKey, setMenuKey] = useState(null);
  const [collapsedGroupIds, setCollapsedGroupIds] = useState(() => new Set());
  const [activeDrag, setActiveDrag] = useState(null);
  const [dropSlot, setDropSlot] = useState(null);
  const [kbdState, setKbdState] = useState(null);
  const [announcement, setAnnouncement] = useState("");

  const elementRefs = useRef(new Map());
  const pendingFocusRef = useRef(null);
  const dropSlotRef = useRef(null);
  const activeDragRef = useRef(null);
  const springLoadTimerRef = useRef(null);
  const springLoadGroupRef = useRef(null);

  const layout = useMemo(() => getEffectiveLayout(draft), [draft]);
  const grouped = hasSegmentGroups(draft);
  const segmentGroups = useMemo(
    () => layout.filter((node) => node.type === "segment"),
    [layout]
  );
  const exercisesById = useMemo(
    () => new Map((draft.segments || []).map((s) => [s.id, s])),
    [draft.segments]
  );
  const exerciseErrors = useMemo(
    () =>
      Object.fromEntries(
        (draft.segments || []).map((s) => [s.id, exerciseNameError(s.label)])
      ),
    [draft.segments]
  );
  const groupTitleErrors = useMemo(
    () =>
      Object.fromEntries(
        segmentGroups.map((g) => [g.id, segmentTitleError(g.title)])
      ),
    [segmentGroups]
  );

  // Let EditRoutineModal know when Escape should not close the dialog.
  useEffect(() => {
    onActiveInteractionChange?.(
      Boolean(menuKey || activeDrag || kbdState)
    );
  }, [menuKey, activeDrag, kbdState, onActiveInteractionChange]);

  const registerRef = useCallback((key, node) => {
    if (node) elementRefs.current.set(key, node);
    else elementRefs.current.delete(key);
  }, []);

  // Apply deferred focus (new segment title, new exercise name, error jump, handle refocus)
  useEffect(() => {
    const req = pendingFocusRef.current;
    if (!req) return;
    const el = elementRefs.current.get(req.key);
    if (!el) return;
    pendingFocusRef.current = null;
    el.focus();
    if (req.select && typeof el.select === "function") {
      el.select();
    }
    if (req.scroll && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  });

  const announce = useCallback((msg) => {
    setAnnouncement("");
    window.requestAnimationFrame(() => setAnnouncement(msg));
  }, []);

  const clearSpringLoad = useCallback(() => {
    if (springLoadTimerRef.current) {
      window.clearTimeout(springLoadTimerRef.current);
      springLoadTimerRef.current = null;
    }
    springLoadGroupRef.current = null;
  }, []);

  useEffect(() => clearSpringLoad, [clearSpringLoad]);

  const updateDropSlot = useCallback(
    (nextSlot) => {
      const cleaned =
        nextSlot && !isNoOpDropSlot(layout, activeDragRef.current, nextSlot)
          ? nextSlot
          : null;
      dropSlotRef.current = cleaned;
      setDropSlot((prev) => (sameDropSlot(prev, cleaned) ? prev : cleaned));

      // Spring-load collapsed segment after 500ms continuous pointer hover
      if (
        cleaned &&
        cleaned.container === "group" &&
        cleaned.collapsedTarget &&
        activeDragRef.current?.mode === "pointer"
      ) {
        if (springLoadGroupRef.current !== cleaned.groupId) {
          clearSpringLoad();
          springLoadGroupRef.current = cleaned.groupId;
          const gid = cleaned.groupId;
          springLoadTimerRef.current = window.setTimeout(() => {
            setCollapsedGroupIds((prev) => {
              if (!prev.has(gid)) return prev;
              const next = new Set(prev);
              next.delete(gid);
              return next;
            });
            springLoadTimerRef.current = null;
            springLoadGroupRef.current = null;
          }, 500);
        }
      } else {
        clearSpringLoad();
      }
    },
    [clearSpringLoad, layout]
  );

  // Keyboard drag controller (Space to pick up, Up/Down to step slots, Space/Enter to drop, Esc to cancel)
  useEffect(() => {
    if (!kbdState) return undefined;
    function onKey(e) {
      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        const delta = e.key === "ArrowUp" ? -1 : 1;
        setKbdState((prev) => {
          if (!prev) return prev;
          const nextIdx = Math.max(
            0,
            Math.min(prev.slots.length - 1, prev.slotIdx + delta)
          );
          if (nextIdx === prev.slotIdx) return prev;
          const entry = prev.slots[nextIdx];
          const nextSlot = isNoOpDropSlot(layout, prev.drag, entry.slot)
            ? null
            : entry.slot;
          dropSlotRef.current = nextSlot;
          setDropSlot(nextSlot);
          announce(entry.label);
          return { ...prev, slotIdx: nextIdx };
        });
        return;
      }
      if (e.key === " " || e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        const entry = kbdState.slots[kbdState.slotIdx];
        const { drag, itemLabel } = kbdState;
        if (entry && !isNoOpDropSlot(layout, drag, entry.slot)) {
          const nextLayout = applyDropSlot(layout, drag, entry.slot);
          onChangeDraft(applyLayoutChange(draft, nextLayout));
          announce(`Moved ${itemLabel}. ${entry.label}.`);
        } else {
          announce(`${itemLabel} unchanged.`);
        }
        pendingFocusRef.current = {
          key:
            drag.kind === "segment"
              ? `handle:grp:${drag.id}`
              : `handle:ex:${drag.id}`,
          scroll: true,
        };
        activeDragRef.current = null;
        dropSlotRef.current = null;
        setActiveDrag(null);
        setDropSlot(null);
        setKbdState(null);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        const { drag, itemLabel } = kbdState;
        announce(`Cancelled moving ${itemLabel}.`);
        pendingFocusRef.current = {
          key:
            drag.kind === "segment"
              ? `handle:grp:${drag.id}`
              : `handle:ex:${drag.id}`,
        };
        activeDragRef.current = null;
        dropSlotRef.current = null;
        setActiveDrag(null);
        setDropSlot(null);
        setKbdState(null);
      }
    }
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [announce, draft, kbdState, layout, onChangeDraft]);

  const handleKeyboardHandleKeyDown = useCallback(
    (e, kind, id) => {
      if (kbdState) return;
      if (e.key !== " " && e.key !== "Enter") return;
      e.preventDefault();
      e.stopPropagation();
      setMenuKey(null);
      const drag = { kind, id, mode: "keyboard" };
      const slots = buildKeyboardDropSlots(
        layout,
        collapsedGroupIds,
        drag,
        exercisesById
      );
      const startIdx = Math.max(
        0,
        slots.findIndex((s) => s.isStart)
      );
      const itemLabel =
        kind === "segment"
          ? segmentGroups.find((g) => g.id === id)?.title.trim() ||
            "Untitled segment"
          : exercisesById.get(id)?.label || "exercise";
      activeDragRef.current = drag;
      dropSlotRef.current = null;
      setActiveDrag(drag);
      setDropSlot(null);
      setKbdState({ drag, slots, slotIdx: startIdx, itemLabel });
      announce(
        `Picked up ${itemLabel}. Use up and down arrows to move, Space to drop, Escape to cancel.`
      );
    },
    [announce, collapsedGroupIds, exercisesById, kbdState, layout, segmentGroups]
  );

  // CRUD callbacks
  const handleAddSegment = useCallback(() => {
    setMenuKey(null);
    const { routine, groupId } = addSegmentGroup(draft, "");
    onChangeDraft(routine);
    pendingFocusRef.current = {
      key: `grp:${groupId}`,
      select: true,
      scroll: true,
    };
  }, [draft, onChangeDraft]);

  const handleAddExercise = useCallback(
    (groupId = null) => {
      setMenuKey(null);
      if (groupId) {
        setCollapsedGroupIds((prev) => {
          if (!prev.has(groupId)) return prev;
          const next = new Set(prev);
          next.delete(groupId);
          return next;
        });
      }
      const { routine, exerciseId } = addExerciseInLayout(draft, groupId);
      onChangeDraft(routine);
      pendingFocusRef.current = {
        key: `ex:${exerciseId}`,
        select: true,
        scroll: true,
      };
    },
    [draft, onChangeDraft]
  );

  const handleRenameGroup = useCallback(
    (groupId, title) => {
      onChangeDraft(renameSegmentGroup(draft, groupId, title));
    },
    [draft, onChangeDraft]
  );

  const handleDuplicateGroup = useCallback(
    (groupId) => {
      const { routine, groupId: newGroupId } = duplicateSegmentGroup(
        draft,
        groupId
      );
      onChangeDraft(routine);
      if (newGroupId) {
        pendingFocusRef.current = {
          key: `grp:${newGroupId}`,
          select: true,
          scroll: true,
        };
      }
    },
    [draft, onChangeDraft]
  );

  const handleUngroup = useCallback(
    (groupId) => {
      const title =
        segmentGroups.find((g) => g.id === groupId)?.title.trim() || "segment";
      setCollapsedGroupIds((prev) => {
        if (!prev.has(groupId)) return prev;
        const next = new Set(prev);
        next.delete(groupId);
        return next;
      });
      onChangeDraft(ungroupSegmentGroup(draft, groupId));
      announce(`Ungrouped ${title}.`);
    },
    [announce, draft, onChangeDraft, segmentGroups]
  );

  const handleDeleteGroup = useCallback(
    (group) => {
      if (!canDeleteSegmentGroup(draft, group.id)) return;
      const count = group.exerciseIds.length;
      const runDelete = () => {
        setCollapsedGroupIds((prev) => {
          if (!prev.has(group.id)) return prev;
          const next = new Set(prev);
          next.delete(group.id);
          return next;
        });
        onChangeDraft(deleteSegmentGroup(draft, group.id));
        announce(`Deleted segment ${group.title.trim() || "Untitled segment"}.`);
      };
      if (count === 0) {
        runDelete();
        return;
      }
      const displayTitle = group.title.trim() || "Untitled segment";
      const subtotal = formatDuration(segmentSubtotalSec(group, exercisesById));
      onRequestConfirm?.({
        title: `Delete “${displayTitle}”?`,
        body: `This deletes the segment and its ${formatCountLabel(count)} (${subtotal}).`,
        confirmLabel: "Delete segment",
        danger: true,
        run: runDelete,
      });
    },
    [announce, draft, exercisesById, onChangeDraft, onRequestConfirm]
  );

  const handleUpdateExercise = useCallback(
    (exId, patch) => {
      onChangeDraft({
        ...draft,
        segments: (draft.segments || []).map((s) =>
          s.id === exId ? { ...s, ...patch } : s
        ),
      });
    },
    [draft, onChangeDraft]
  );

  const handleDuplicateExercise = useCallback(
    (exId) => {
      const { routine, exerciseId } = duplicateExerciseInLayout(draft, exId);
      onChangeDraft(routine);
      if (exerciseId) {
        pendingFocusRef.current = { key: `ex:${exerciseId}`, select: true };
      }
    },
    [draft, onChangeDraft]
  );

  const handleRemoveExercise = useCallback(
    (exId) => {
      if ((draft.segments || []).length <= 1) return;
      const label = exercisesById.get(exId)?.label || "exercise";
      onChangeDraft(removeExerciseFromLayout(draft, exId));
      announce(`Deleted ${label}.`);
    },
    [announce, draft, exercisesById, onChangeDraft]
  );

  const handleMoveInContainer = useCallback(
    (kind, id, delta) => {
      const next = moveNodeInContainer(draft, kind, id, delta);
      if (next === draft) return;
      onChangeDraft(next);
      const name =
        kind === "segment"
          ? segmentGroups.find((g) => g.id === id)?.title.trim() || "segment"
          : exercisesById.get(id)?.label || "exercise";
      announce(`Moved ${name} ${delta < 0 ? "up" : "down"}.`);
      pendingFocusRef.current = {
        key: kind === "segment" ? `handle:grp:${id}` : `handle:ex:${id}`,
        scroll: true,
      };
    },
    [announce, draft, exercisesById, onChangeDraft, segmentGroups]
  );

  const handleMoveToTarget = useCallback(
    (exId, targetGroupId) => {
      const next = moveExerciseToTarget(draft, exId, targetGroupId);
      if (next === draft) return;
      onChangeDraft(next);
      const exLabel = exercisesById.get(exId)?.label || "exercise";
      const destLabel = targetGroupId
        ? segmentGroups.find((g) => g.id === targetGroupId)?.title.trim() ||
          "Untitled segment"
        : "Ungrouped";
      announce(`Moved ${exLabel} to ${destLabel}.`);
      pendingFocusRef.current = { key: `handle:ex:${exId}`, scroll: true };
    },
    [announce, draft, exercisesById, onChangeDraft, segmentGroups]
  );

  const handleToggleCollapse = useCallback((groupId) => {
    setCollapsedGroupIds((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  }, []);

  const handleExpandAndFocusError = useCallback((groupId, firstErrExId) => {
    setCollapsedGroupIds((prev) => {
      const next = new Set(prev);
      next.delete(groupId);
      return next;
    });
    if (firstErrExId) {
      pendingFocusRef.current = {
        key: `ex:${firstErrExId}`,
        select: true,
        scroll: true,
      };
    }
  }, []);

  const allCollapsed =
    segmentGroups.length >= 2 &&
    segmentGroups.every((g) => collapsedGroupIds.has(g.id));

  const handleToggleCollapseAll = useCallback(() => {
    if (allCollapsed) {
      setCollapsedGroupIds(new Set());
    } else {
      setCollapsedGroupIds(new Set(segmentGroups.map((g) => g.id)));
    }
  }, [allCollapsed, segmentGroups]);

  // Pointer DnD handlers for @dnd-kit/react
  const handleDragStart = useCallback((event) => {
    const source = event?.operation?.source;
    const data = source?.data;
    if (!data?.kind || !data?.id) return;
    setMenuKey(null);
    setKbdState(null);
    const drag = { kind: data.kind, id: data.id, mode: "pointer" };
    activeDragRef.current = drag;
    dropSlotRef.current = null;
    setActiveDrag(drag);
    setDropSlot(null);
  }, []);

  const handleDragMoveOrOver = useCallback(
    (event) => {
      if (!activeDragRef.current) return;
      const slot = resolvePointerDropSlot(
        event,
        layout,
        collapsedGroupIds,
        activeDragRef.current
      );
      updateDropSlot(slot);
    },
    [collapsedGroupIds, layout, updateDropSlot]
  );

  const handleDragEnd = useCallback(
    (event) => {
      clearSpringLoad();
      const drag = activeDragRef.current;
      let finalSlot = dropSlotRef.current;
      if (!event?.canceled && drag && event?.operation?.target) {
        const latest = resolvePointerDropSlot(
          event,
          layout,
          collapsedGroupIds,
          drag
        );
        if (latest) finalSlot = latest;
      }

      activeDragRef.current = null;
      dropSlotRef.current = null;
      setActiveDrag(null);
      setDropSlot(null);

      if (
        event?.canceled ||
        !drag ||
        !finalSlot ||
        isNoOpDropSlot(layout, drag, finalSlot)
      ) {
        return;
      }

      const nextLayout = applyDropSlot(layout, drag, finalSlot);
      onChangeDraft(applyLayoutChange(draft, nextLayout));

      const name =
        drag.kind === "segment"
          ? segmentGroups.find((g) => g.id === drag.id)?.title.trim() ||
            "segment"
          : exercisesById.get(drag.id)?.label || "exercise";
      if (finalSlot.container === "group") {
        const dest =
          segmentGroups.find((g) => g.id === finalSlot.groupId)?.title.trim() ||
          "segment";
        announce(`Moved ${name} into ${dest}.`);
      } else {
        announce(`Moved ${name}.`);
      }
    },
    [
      announce,
      clearSpringLoad,
      collapsedGroupIds,
      draft,
      exercisesById,
      layout,
      onChangeDraft,
      segmentGroups,
    ]
  );

  const showRootDropAt = (idx) =>
    dropSlot && dropSlot.container === "root" && dropSlot.index === idx;

  return (
    <div className="ce-segments">
      <div className="ce-segments__head">
        <h3>Exercises · {formatDuration(sessionTotalSec(draft))}</h3>
        <div className="ce-segments__head-actions">
          {segmentGroups.length >= 2 ? (
            <button
              type="button"
              className="ce-segments__head-btn ce-segments__head-btn--muted"
              onClick={handleToggleCollapseAll}
            >
              {allCollapsed ? "Expand all" : "Collapse all"}
            </button>
          ) : null}
          <button
            type="button"
            className="ce-segments__head-btn"
            onClick={handleAddSegment}
          >
            + Add segment
          </button>
        </div>
      </div>

      <DragDropProvider
        sensors={SENSORS}
        onDragStart={handleDragStart}
        onDragOver={handleDragMoveOrOver}
        onDragMove={handleDragMoveOrOver}
        onDragEnd={handleDragEnd}
      >
        <ul
          className={`ce-segment-list${grouped ? " is-grouped" : ""}${
            activeDrag ? " is-reordering" : ""
          }`}
        >
          {layout.map((node, rootIdx) => {
            if (node.type === "segment") {
              return (
                <React.Fragment key={node.id}>
                  {showRootDropAt(rootIdx) ? <DropLine /> : null}
                  <SegmentGroupCard
                    group={node}
                    rootIndex={rootIdx}
                    rootLength={layout.length}
                    exercisesById={exercisesById}
                    allSegmentGroups={segmentGroups}
                    totalExercises={(draft.segments || []).length}
                    collapsed={collapsedGroupIds.has(node.id)}
                    canDelete={canDeleteSegmentGroup(draft, node.id)}
                    titleError={groupTitleErrors[node.id]}
                    childErrors={exerciseErrors}
                    dropSlot={dropSlot}
                    activeDrag={activeDrag}
                    isKeyboardDragged={
                      activeDrag?.mode === "keyboard" &&
                      activeDrag.kind === "segment" &&
                      activeDrag.id === node.id
                    }
                    menuKey={menuKey}
                    setMenuKey={setMenuKey}
                    onToggleCollapse={handleToggleCollapse}
                    onExpandAndFocusError={handleExpandAndFocusError}
                    onRenameGroup={handleRenameGroup}
                    onAddExercise={handleAddExercise}
                    onDuplicateGroup={handleDuplicateGroup}
                    onMoveGroup={(gid, delta) =>
                      handleMoveInContainer("segment", gid, delta)
                    }
                    onUngroup={handleUngroup}
                    onDeleteGroup={handleDeleteGroup}
                    onUpdateExercise={handleUpdateExercise}
                    onDuplicateExercise={handleDuplicateExercise}
                    onRemoveExercise={handleRemoveExercise}
                    onMoveInContainer={handleMoveInContainer}
                    onMoveToTarget={handleMoveToTarget}
                    onDurationFieldDirty={onDurationFieldDirty}
                    onKeyboardHandleKeyDown={handleKeyboardHandleKeyDown}
                    registerRef={registerRef}
                    DurationField={DurationField}
                    OverflowMenu={OverflowMenu}
                  />
                </React.Fragment>
              );
            }

            const seg = exercisesById.get(node.id);
            if (!seg) return null;
            return (
              <React.Fragment key={seg.id}>
                {showRootDropAt(rootIdx) ? <DropLine /> : null}
                <ExerciseRow
                  seg={seg}
                  groupId={null}
                  indexInContainer={rootIdx}
                  containerLength={layout.length}
                  rootIndex={rootIdx}
                  allSegmentGroups={segmentGroups}
                  totalExercises={(draft.segments || []).length}
                  error={exerciseErrors[seg.id]}
                  menuOpen={menuKey === `ex:${seg.id}`}
                  onToggleMenu={() =>
                    setMenuKey((k) =>
                      k === `ex:${seg.id}` ? null : `ex:${seg.id}`
                    )
                  }
                  onCloseMenu={() => setMenuKey(null)}
                  onUpdate={handleUpdateExercise}
                  onDuplicate={handleDuplicateExercise}
                  onRemove={handleRemoveExercise}
                  onMoveInContainer={handleMoveInContainer}
                  onMoveToTarget={handleMoveToTarget}
                  onDurationFieldDirty={onDurationFieldDirty}
                  onKeyboardHandleKeyDown={handleKeyboardHandleKeyDown}
                  isKeyboardDragged={
                    activeDrag?.mode === "keyboard" &&
                    activeDrag.kind === "exercise" &&
                    activeDrag.id === seg.id
                  }
                  registerRef={registerRef}
                  DurationField={DurationField}
                  OverflowMenu={OverflowMenu}
                />
              </React.Fragment>
            );
          })}

          {showRootDropAt(layout.length) ? <DropLine /> : null}

          <RootBottomActions
            onAddExercise={() => handleAddExercise(null)}
            onAddSegment={handleAddSegment}
          />
        </ul>

        <DragOverlay dropAnimation={null}>
          {(source) => {
            const data = source?.data;
            if (!data) return null;
            if (data.kind === "segment") {
              const grp = segmentGroups.find((g) => g.id === data.id);
              if (!grp) return null;
              const subtotal = segmentSubtotalSec(grp, exercisesById);
              return (
                <div className="ce-drag-overlay ce-drag-overlay--group">
                  <span className="ce-drag-overlay__handle" aria-hidden="true">
                    ⋮⋮
                  </span>
                  <ChevronRightIcon expanded={false} />
                  <span className="ce-drag-overlay__title">
                    {grp.title.trim() || "Untitled segment"}
                  </span>
                  <span className="ce-drag-overlay__meta">
                    {formatCountLabel(grp.exerciseIds.length)} ·{" "}
                    {formatDuration(subtotal)}
                  </span>
                </div>
              );
            }
            const seg = exercisesById.get(data.id);
            if (!seg) return null;
            return (
              <div className="ce-drag-overlay ce-drag-overlay--exercise">
                <span className="ce-drag-overlay__handle" aria-hidden="true">
                  ⋮⋮
                </span>
                <span className="ce-drag-overlay__title">
                  {seg.label || "Untitled exercise"}
                </span>
                <span className="ce-drag-overlay__meta">
                  {formatMmSsShort(seg.durationSec)}
                </span>
              </div>
            );
          }}
        </DragOverlay>
      </DragDropProvider>

      <div className="ce-sr-only" aria-live="assertive" aria-atomic="true">
        {announcement}
      </div>
    </div>
  );
}
