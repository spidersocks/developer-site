/**
 * Pure editor mutations & DnD slot math for optional 1-level routine segments.
 * Every mutation keeps `routine.segments` synced to depth-first playback order
 * and drops `routine.exerciseLayout` whenever 0 segment groups remain.
 */

import {
  applyLayoutChange,
  DEFAULT_EXERCISE_DURATION_SEC,
  getEffectiveLayout,
  newId,
} from "./routines.js";

/**
 * Append a new empty segment group at the bottom of the routine layout.
 * @param {import("./routines.js").Session} routine
 * @param {string} [title]
 */
export function addSegmentGroup(routine, title = "") {
  const layout = getEffectiveLayout(routine);
  const groupId = newId("grp");
  const nextLayout = [
    ...layout,
    { type: "segment", id: groupId, title, exerciseIds: [] },
  ];
  return {
    routine: applyLayoutChange(routine, nextLayout),
    groupId,
  };
}

/**
 * Append a new exercise (60s) either inside a segment group or at root level.
 * @param {import("./routines.js").Session} routine
 * @param {string | null} [groupId]
 */
export function addExerciseInLayout(routine, groupId = null) {
  const exercise = {
    id: newId("seg"),
    label: "New exercise",
    durationSec: DEFAULT_EXERCISE_DURATION_SEC,
  };
  const nextSegments = [...(routine.segments || []), exercise];
  const layout = getEffectiveLayout(routine);
  let nextLayout;
  if (groupId) {
    let found = false;
    nextLayout = layout.map((node) => {
      if (node.type === "segment" && node.id === groupId) {
        found = true;
        return { ...node, exerciseIds: [...node.exerciseIds, exercise.id] };
      }
      return node;
    });
    if (!found) {
      nextLayout = [...layout, { type: "exercise", id: exercise.id }];
    }
  } else {
    nextLayout = [...layout, { type: "exercise", id: exercise.id }];
  }
  return {
    routine: applyLayoutChange(routine, nextLayout, nextSegments),
    exerciseId: exercise.id,
  };
}

/**
 * Rename a segment group inline (preserves raw draft text while typing).
 * @param {import("./routines.js").Session} routine
 * @param {string} groupId
 * @param {string} title
 */
export function renameSegmentGroup(routine, groupId, title) {
  const layout = getEffectiveLayout(routine);
  const nextLayout = layout.map((node) =>
    node.type === "segment" && node.id === groupId ? { ...node, title } : node
  );
  return applyLayoutChange(routine, nextLayout);
}

/**
 * Deep-duplicate a segment group and all its exercises immediately below it.
 * Child exercise labels are NOT suffixed with `(copy)` to stay within 30 chars.
 * @param {import("./routines.js").Session} routine
 * @param {string} groupId
 */
export function duplicateSegmentGroup(routine, groupId) {
  const layout = getEffectiveLayout(routine);
  const idx = layout.findIndex(
    (node) => node.type === "segment" && node.id === groupId
  );
  if (idx < 0) return { routine, groupId: null };
  const source = layout[idx];
  const byId = new Map((routine.segments || []).map((s) => [s.id, s]));
  const clonedExercises = [];
  const clonedIds = [];
  for (const exId of source.exerciseIds) {
    const orig = byId.get(exId);
    if (!orig) continue;
    const copyId = newId("seg");
    clonedIds.push(copyId);
    clonedExercises.push({ ...orig, id: copyId });
  }
  const newGroupId = newId("grp");
  const baseTitle = String(source.title || "").trim();
  const copyGroup = {
    type: "segment",
    id: newGroupId,
    title: baseTitle ? `${baseTitle} (copy)` : "",
    exerciseIds: clonedIds,
  };
  const nextLayout = [...layout];
  nextLayout.splice(idx + 1, 0, copyGroup);
  const nextSegments = [...(routine.segments || []), ...clonedExercises];
  return {
    routine: applyLayoutChange(routine, nextLayout, nextSegments),
    groupId: newGroupId,
  };
}

/**
 * Remove only the segment wrapper, keeping its exercises in-place at root.
 * When this removes the last segment group, exerciseLayout drops to flat mode.
 * @param {import("./routines.js").Session} routine
 * @param {string} groupId
 */
export function ungroupSegmentGroup(routine, groupId) {
  const layout = getEffectiveLayout(routine);
  const nextLayout = [];
  for (const node of layout) {
    if (node.type === "segment" && node.id === groupId) {
      for (const exId of node.exerciseIds) {
        nextLayout.push({ type: "exercise", id: exId });
      }
    } else {
      nextLayout.push(node);
    }
  }
  return applyLayoutChange(routine, nextLayout);
}

/**
 * Whether deleting a segment group (+ its exercises) is allowed.
 * Routine must keep >= 1 exercise overall.
 * @param {import("./routines.js").Session} routine
 * @param {string} groupId
 */
export function canDeleteSegmentGroup(routine, groupId) {
  const layout = getEffectiveLayout(routine);
  const group = layout.find(
    (node) => node.type === "segment" && node.id === groupId
  );
  if (!group) return false;
  const total = (routine.segments || []).length;
  return total - group.exerciseIds.length >= 1;
}

/**
 * Delete a segment group along with all exercises inside it.
 * No-op if deleting it would leave 0 exercises in the routine.
 * @param {import("./routines.js").Session} routine
 * @param {string} groupId
 */
export function deleteSegmentGroup(routine, groupId) {
  if (!canDeleteSegmentGroup(routine, groupId)) return routine;
  const layout = getEffectiveLayout(routine);
  const group = layout.find(
    (node) => node.type === "segment" && node.id === groupId
  );
  if (!group) return routine;
  const dropIds = new Set(group.exerciseIds);
  const nextSegments = (routine.segments || []).filter(
    (seg) => !dropIds.has(seg.id)
  );
  const nextLayout = layout.filter(
    (node) => !(node.type === "segment" && node.id === groupId)
  );
  return applyLayoutChange(routine, nextLayout, nextSegments);
}

/**
 * Duplicate a single exercise immediately after itself in the same container.
 * @param {import("./routines.js").Session} routine
 * @param {string} exerciseId
 */
export function duplicateExerciseInLayout(routine, exerciseId) {
  const segments = routine.segments || [];
  const orig = segments.find((s) => s.id === exerciseId);
  if (!orig) return { routine, exerciseId: null };
  const copy = {
    ...orig,
    id: newId("seg"),
    label: `${orig.label} (copy)`,
  };
  const nextSegments = [...segments, copy];
  const layout = getEffectiveLayout(routine);
  const nextLayout = [];
  for (const node of layout) {
    if (node.type === "exercise" && node.id === exerciseId) {
      nextLayout.push(node, { type: "exercise", id: copy.id });
    } else if (node.type === "segment") {
      const childIdx = node.exerciseIds.indexOf(exerciseId);
      if (childIdx >= 0) {
        const nextIds = [...node.exerciseIds];
        nextIds.splice(childIdx + 1, 0, copy.id);
        nextLayout.push({ ...node, exerciseIds: nextIds });
      } else {
        nextLayout.push(node);
      }
    } else {
      nextLayout.push(node);
    }
  }
  return {
    routine: applyLayoutChange(routine, nextLayout, nextSegments),
    exerciseId: copy.id,
  };
}

/**
 * Remove a single exercise from both flat segments and exerciseLayout.
 * Guards against removing the routine's last exercise.
 * @param {import("./routines.js").Session} routine
 * @param {string} exerciseId
 */
export function removeExerciseFromLayout(routine, exerciseId) {
  const segments = routine.segments || [];
  if (segments.length <= 1) return routine;
  const nextSegments = segments.filter((s) => s.id !== exerciseId);
  const layout = getEffectiveLayout(routine);
  const nextLayout = [];
  for (const node of layout) {
    if (node.type === "exercise") {
      if (node.id !== exerciseId) nextLayout.push(node);
    } else if (node.type === "segment") {
      nextLayout.push({
        ...node,
        exerciseIds: node.exerciseIds.filter((id) => id !== exerciseId),
      });
    }
  }
  return applyLayoutChange(routine, nextLayout, nextSegments);
}

/**
 * Move a segment or exercise up (-1) or down (+1) within its current container.
 * @param {import("./routines.js").Session} routine
 * @param {"segment" | "exercise"} kind
 * @param {string} id
 * @param {-1 | 1} delta
 */
export function moveNodeInContainer(routine, kind, id, delta) {
  const layout = getEffectiveLayout(routine);
  if (kind === "segment") {
    const idx = layout.findIndex((n) => n.type === "segment" && n.id === id);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= layout.length) return routine;
    const nextLayout = [...layout];
    const [moved] = nextLayout.splice(idx, 1);
    nextLayout.splice(target, 0, moved);
    return applyLayoutChange(routine, nextLayout);
  }
  const rootIdx = layout.findIndex((n) => n.type === "exercise" && n.id === id);
  if (rootIdx >= 0) {
    const target = rootIdx + delta;
    if (target < 0 || target >= layout.length) return routine;
    const nextLayout = [...layout];
    const [moved] = nextLayout.splice(rootIdx, 1);
    nextLayout.splice(target, 0, moved);
    return applyLayoutChange(routine, nextLayout);
  }
  let changed = false;
  const nextLayout = layout.map((node) => {
    if (node.type !== "segment") return node;
    const idx = node.exerciseIds.indexOf(id);
    if (idx < 0) return node;
    const target = idx + delta;
    if (target < 0 || target >= node.exerciseIds.length) return node;
    changed = true;
    const nextIds = [...node.exerciseIds];
    const [moved] = nextIds.splice(idx, 1);
    nextIds.splice(target, 0, moved);
    return { ...node, exerciseIds: nextIds };
  });
  return changed ? applyLayoutChange(routine, nextLayout) : routine;
}

/**
 * Move an exercise to a target segment (appending to end) or to root ungrouped
 * (`targetGroupId === null`, placing immediately after its former segment).
 * @param {import("./routines.js").Session} routine
 * @param {string} exerciseId
 * @param {string | null} targetGroupId
 */
export function moveExerciseToTarget(routine, exerciseId, targetGroupId) {
  const layout = getEffectiveLayout(routine);
  let formerGroupIdx = -1;
  let alreadyInTarget = false;
  for (let i = 0; i < layout.length; i++) {
    const node = layout[i];
    if (node.type === "exercise" && node.id === exerciseId && !targetGroupId) {
      alreadyInTarget = true;
    } else if (
      node.type === "segment" &&
      node.exerciseIds.includes(exerciseId)
    ) {
      formerGroupIdx = i;
      if (targetGroupId && node.id === targetGroupId) {
        alreadyInTarget = true;
      }
    }
  }
  if (alreadyInTarget) return routine;

  const stripped = [];
  let insertAfterStrippedIdx = -1;
  for (let i = 0; i < layout.length; i++) {
    const node = layout[i];
    if (node.type === "exercise") {
      if (node.id !== exerciseId) stripped.push(node);
    } else if (node.type === "segment") {
      const nextNode = {
        ...node,
        exerciseIds: node.exerciseIds.filter((id) => id !== exerciseId),
      };
      if (i === formerGroupIdx) {
        insertAfterStrippedIdx = stripped.length;
      }
      stripped.push(nextNode);
    }
  }

  let nextLayout;
  if (targetGroupId) {
    nextLayout = stripped.map((node) =>
      node.type === "segment" && node.id === targetGroupId
        ? { ...node, exerciseIds: [...node.exerciseIds, exerciseId] }
        : node
    );
  } else {
    nextLayout = [...stripped];
    const insertAt =
      insertAfterStrippedIdx >= 0
        ? insertAfterStrippedIdx + 1
        : nextLayout.length;
    nextLayout.splice(insertAt, 0, { type: "exercise", id: exerciseId });
  }
  return applyLayoutChange(routine, nextLayout);
}

/**
 * Locate an item inside layout.
 * @param {import("./routines.js").LayoutNode[]} layout
 * @param {"exercise" | "segment"} kind
 * @param {string} id
 */
export function locateInLayout(layout, kind, id) {
  if (kind === "segment") {
    const rootIndex = layout.findIndex(
      (n) => n.type === "segment" && n.id === id
    );
    return { container: "root", rootIndex, groupId: null, childIndex: -1 };
  }
  for (let i = 0; i < layout.length; i++) {
    const node = layout[i];
    if (node.type === "exercise" && node.id === id) {
      return { container: "root", rootIndex: i, groupId: null, childIndex: -1 };
    }
    if (node.type === "segment") {
      const childIndex = node.exerciseIds.indexOf(id);
      if (childIndex >= 0) {
        return {
          container: "group",
          rootIndex: i,
          groupId: node.id,
          childIndex,
        };
      }
    }
  }
  return { container: null, rootIndex: -1, groupId: null, childIndex: -1 };
}

/**
 * Returns true if dropping `drag` onto `slot` would leave layout unchanged.
 * @param {import("./routines.js").LayoutNode[]} layout
 * @param {{ kind: "exercise" | "segment", id: string } | null} drag
 * @param {{ container: "root" | "group", index: number, groupId?: string, collapsedTarget?: boolean } | null} slot
 */
export function isNoOpDropSlot(layout, drag, slot) {
  if (!drag || !slot) return true;
  const loc = locateInLayout(layout, drag.kind, drag.id);
  if (!loc.container) return true;
  if (drag.kind === "segment") {
    if (slot.container !== "root") return true;
    return slot.index === loc.rootIndex || slot.index === loc.rootIndex + 1;
  }
  if (slot.container === "root") {
    return (
      loc.container === "root" &&
      (slot.index === loc.rootIndex || slot.index === loc.rootIndex + 1)
    );
  }
  if (slot.container === "group") {
    return (
      loc.container === "group" &&
      loc.groupId === slot.groupId &&
      (slot.collapsedTarget ||
        slot.index === loc.childIndex ||
        slot.index === loc.childIndex + 1)
    );
  }
  return true;
}

/**
 * Apply a DropSlot move for an exercise or segment to a LayoutNode[].
 * @param {import("./routines.js").LayoutNode[]} layout
 * @param {{ kind: "exercise" | "segment", id: string }} drag
 * @param {{ container: "root" | "group", index: number, groupId?: string }} slot
 * @returns {import("./routines.js").LayoutNode[]}
 */
export function applyDropSlot(layout, drag, slot) {
  if (isNoOpDropSlot(layout, drag, slot)) return layout;
  const loc = locateInLayout(layout, drag.kind, drag.id);

  if (drag.kind === "segment") {
    const next = [...layout];
    const [moved] = next.splice(loc.rootIndex, 1);
    const insertIdx =
      slot.index > loc.rootIndex ? slot.index - 1 : slot.index;
    next.splice(Math.max(0, Math.min(next.length, insertIdx)), 0, moved);
    return next;
  }

  // Exercise move
  const next = [];
  for (let i = 0; i < layout.length; i++) {
    const node = layout[i];
    if (node.type === "exercise") {
      if (loc.container === "root" && i === loc.rootIndex) continue;
      next.push(node);
    } else if (node.type === "segment") {
      if (loc.container === "group" && node.id === loc.groupId) {
        const ids = [...node.exerciseIds];
        ids.splice(loc.childIndex, 1);
        next.push({ ...node, exerciseIds: ids });
      } else {
        next.push({ ...node, exerciseIds: [...node.exerciseIds] });
      }
    }
  }

  if (slot.container === "root") {
    const insertIdx =
      loc.container === "root" && slot.index > loc.rootIndex
        ? slot.index - 1
        : slot.index;
    next.splice(Math.max(0, Math.min(next.length, insertIdx)), 0, {
      type: "exercise",
      id: drag.id,
    });
    return next;
  }

  const targetGroup = next.find(
    (n) => n.type === "segment" && n.id === slot.groupId
  );
  if (!targetGroup) return layout;
  const insertIdx =
    loc.container === "group" &&
    loc.groupId === slot.groupId &&
    slot.index > loc.childIndex
      ? slot.index - 1
      : slot.index;
  targetGroup.exerciseIds.splice(
    Math.max(0, Math.min(targetGroup.exerciseIds.length, insertIdx)),
    0,
    drag.id
  );
  return next;
}

/**
 * Build ordered keyboard-accessible drop slots in visual top-to-bottom order.
 * Includes the item's starting position so ArrowUp/ArrowDown always step
 * cleanly from where the item began.
 * @param {import("./routines.js").LayoutNode[]} layout
 * @param {Set<string>} collapsedGroupIds
 * @param {{ kind: "exercise" | "segment", id: string }} drag
 * @param {Map<string, import("./routines.js").Segment>} exerciseById
 */
export function buildKeyboardDropSlots(
  layout,
  collapsedGroupIds,
  drag,
  exerciseById
) {
  const slots = [];
  const hasGroups = layout.some((n) => n.type === "segment");
  const loc = locateInLayout(layout, drag.kind, drag.id);

  const labelForNode = (node) => {
    if (!node) return "";
    if (node.type === "segment") return node.title.trim() || "Untitled segment";
    return exerciseById.get(node.id)?.label || "exercise";
  };

  if (drag.kind === "segment") {
    for (let i = 0; i <= layout.length; i++) {
      // Skip the redundant second boundary around the dragged segment itself
      if (i === loc.rootIndex + 1) continue;
      const isStart = i === loc.rootIndex;
      const beforeNode = layout[i];
      const posNum = i > loc.rootIndex ? i : i + 1;
      const label = isStart
        ? `Current position (${posNum} of ${layout.length})`
        : beforeNode
          ? `Before ${labelForNode(beforeNode)}`
          : "At end of routine";
      slots.push({
        slot: { container: "root", index: i },
        isStart,
        label,
      });
    }
    return slots;
  }

  // Exercise slots: root boundaries + inside each segment
  for (let i = 0; i <= layout.length; i++) {
    // Skip redundant trailing boundary of the dragged root exercise itself
    if (loc.container === "root" && i === loc.rootIndex + 1) {
      // Nothing to push for this boundary
    } else {
      const isStart = loc.container === "root" && i === loc.rootIndex;
      const beforeNode = layout[i];
      const prefix = hasGroups ? "Ungrouped, " : "";
      const label = isStart
        ? `${prefix}current position`
        : beforeNode
          ? `${prefix}before ${labelForNode(beforeNode)}`
          : hasGroups
            ? "Ungrouped, at end of routine"
            : "At end of routine";
      slots.push({
        slot: { container: "root", index: i },
        isStart,
        label,
      });
    }

    const node = layout[i];
    if (node && node.type === "segment") {
      const groupTitle = node.title.trim() || "Untitled segment";
      const isCollapsed = collapsedGroupIds.has(node.id);
      if (isCollapsed) {
        const isStart =
          loc.container === "group" && loc.groupId === node.id;
        slots.push({
          slot: {
            container: "group",
            groupId: node.id,
            index: node.exerciseIds.length,
            collapsedTarget: true,
          },
          isStart,
          label: isStart
            ? `Inside ${groupTitle} (current segment)`
            : `Inside ${groupTitle} (append)`,
        });
      } else {
        const count = node.exerciseIds.length;
        for (let j = 0; j <= count; j++) {
          if (
            loc.container === "group" &&
            loc.groupId === node.id &&
            j === loc.childIndex + 1
          ) {
            continue;
          }
          const isStart =
            loc.container === "group" &&
            loc.groupId === node.id &&
            j === loc.childIndex;
          const totalAfter =
            loc.container === "group" && loc.groupId === node.id
              ? count
              : count + 1;
          const pos =
            loc.container === "group" &&
            loc.groupId === node.id &&
            j > loc.childIndex
              ? j
              : j + 1;
          slots.push({
            slot: { container: "group", groupId: node.id, index: j },
            isStart,
            label:
              count === 0
                ? `Inside ${groupTitle} (empty segment)`
                : isStart
                  ? `Inside ${groupTitle}, current position ${pos} of ${totalAfter}`
                  : `Inside ${groupTitle}, position ${pos} of ${totalAfter}`,
          });
        }
      }
    }
  }
  return slots;
}
