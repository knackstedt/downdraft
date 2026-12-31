// Boundary tests for the runtime-agnostic html-ui accessibility composer.
// These tests deliberately use a recording adapter: they validate tree ids,
// graft ordering, coordinate transforms, focus, and action routing without
// requiring an AT-SPI bus.

import { describe, expect, it } from "bun:test";
import {
  ACCESSIBILITY_ROOT_TREE_ID,
  AccessibilityBridge,
  accessibilityTreeIdForSource,
  type AccessibilityAdapter,
} from "./accessibility-bridge";
import type { AccessKitNodeJson, AccessKitTreeUpdateJson } from "@downdraft/engine/libraries/blitz-ui/native-osr-ffi";

function node(role: string, properties: Record<string, unknown> = {}): AccessKitNodeJson {
  return { role, actions: 0, childActions: 0, flags: 0, properties };
}

function docTree(label = "Save"): AccessKitTreeUpdateJson {
  return {
    nodes: [
      [2, node("window")],
      [3, node("button", { label })],
    ],
    tree: { root: 2 },
    treeId: ACCESSIBILITY_ROOT_TREE_ID,
    focus: 3,
  };
}

const geom = {
  x: 10, y: 20, width: 100, height: 80,
  scale: 2, scrollX: 5, scrollY: 7, z: 1,
};

class RecordingAdapter implements AccessibilityAdapter {
  readonly backend = "recording";
  updates: AccessKitTreeUpdateJson[] = [];
  events: unknown[] = [];
  update(update: AccessKitTreeUpdateJson): boolean {
    this.updates.push(structuredClone(update));
    return true;
  }
  pollEvents(): unknown[] {
    return this.events.splice(0);
  }
}

describe("AccessibilityBridge", () => {
  it("derives stable RFC-shaped subtree ids from panel ids", () => {
    const a = accessibilityTreeIdForSource("panel-main");
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(accessibilityTreeIdForSource("panel-main")).toBe(a);
    expect(accessibilityTreeIdForSource("panel-other")).not.toBe(a);
  });

  it("pushes the root graft before its subtree and rewrites document geometry", () => {
    const adapter = new RecordingAdapter();
    const bridge = new AccessibilityBridge(adapter, { autoPoll: false });
    const source = docTree();
    bridge.setSource("panel-main", source, geom);
    bridge.dispose();

    expect(adapter.updates).toHaveLength(2);
    const [root, subtree] = adapter.updates;
    expect(root?.treeId).toBe(ACCESSIBILITY_ROOT_TREE_ID);
    expect(root?.tree).toEqual({ root: 0 });
    expect(root?.focus).toBe(0);

    const graft = root?.nodes.find(([id]) => id === 1)?.[1];
    expect(graft?.role).toBe("genericContainer");
    expect(graft?.properties.treeId).toBe(accessibilityTreeIdForSource("panel-main"));
    expect(graft?.properties.transform).toEqual([2, 0, 0, 2, 0, 6]);
    expect(graft?.properties.bounds).toEqual({ x0: 0, y0: 0, x1: 100, y1: 80 });

    expect(subtree?.treeId).toBe(accessibilityTreeIdForSource("panel-main"));
    const subRoot = subtree?.nodes.find(([id]) => id === 2)?.[1];
    expect(subRoot?.role).toBe("document");
    expect(subRoot?.properties.bounds).toEqual({ x0: 0, y0: 0, x1: 100, y1: 80 });
    // The worker-owned source snapshot remains a standalone root tree.
    expect(source.nodes[0]?.[1].role).toBe("window");
  });

  it("republishes only changed pieces for focus, geometry, and document updates", () => {
    const adapter = new RecordingAdapter();
    const bridge = new AccessibilityBridge(adapter, { autoPoll: false });
    bridge.setSource("panel-main", docTree(), geom);
    expect(adapter.updates).toHaveLength(2);

    bridge.setSourceFocus("panel-main", true);
    expect(adapter.updates).toHaveLength(3);
    expect(adapter.updates[2]?.treeId).toBe(ACCESSIBILITY_ROOT_TREE_ID);
    expect(adapter.updates[2]?.focus).toBe(1);

    bridge.updateGeometry("panel-main", { ...geom, x: 30 });
    expect(adapter.updates).toHaveLength(4);
    expect(adapter.updates[3]?.treeId).toBe(ACCESSIBILITY_ROOT_TREE_ID);
    const graft = adapter.updates[3]?.nodes.find(([id]) => id === 1)?.[1];
    expect(graft?.properties.transform).toEqual([2, 0, 0, 2, 20, 6]);

    // A pure move is graft-only, but a viewport resize also rewrites the
    // synthetic document root bounds and republishes that subtree once.
    bridge.updateGeometry("panel-main", { ...geom, x: 30, width: 120, height: 90 });
    expect(adapter.updates).toHaveLength(6);
    expect(adapter.updates[4]?.treeId).toBe(ACCESSIBILITY_ROOT_TREE_ID);
    expect(adapter.updates[5]?.treeId).toBe(accessibilityTreeIdForSource("panel-main"));
    expect(adapter.updates[5]?.nodes.find(([id]) => id === 2)?.[1].properties.bounds)
      .toEqual({ x0: 0, y0: 0, x1: 120, y1: 90 });

    bridge.setSource("panel-main", docTree("Save now"), { ...geom, x: 30, width: 120, height: 90 });
    expect(adapter.updates).toHaveLength(7);
    expect(adapter.updates[6]?.treeId).toBe(accessibilityTreeIdForSource("panel-main"));
    bridge.dispose();
  });

  it("never focuses a graft before its first subtree exists", () => {
    const adapter = new RecordingAdapter();
    const bridge = new AccessibilityBridge(adapter, { autoPoll: false });
    bridge.setSourceFocus("panel-main", true); // no-op before the source exists
    bridge.setSource("panel-main", docTree(), geom);
    bridge.setSourceFocus("panel-main", true);
    // With focus already known before a late replacement snapshot, the first
    // graft-introducing root still uses window focus; a follow-up root update
    // focuses the graft after the subtree has been published.
    const firstRoot = adapter.updates[0];
    expect(firstRoot?.focus).toBe(0);
    expect(adapter.updates.some((u) => u.treeId === ACCESSIBILITY_ROOT_TREE_ID && u.focus === 1)).toBe(true);
    const firstFocusIndex = adapter.updates.findIndex((u) => u.treeId === ACCESSIBILITY_ROOT_TREE_ID && u.focus === 1);
    const firstSubtreeIndex = adapter.updates.findIndex((u) => u.treeId === accessibilityTreeIdForSource("panel-main"));
    expect(firstFocusIndex).toBeGreaterThan(firstSubtreeIndex);
    bridge.dispose();
  });

  it("activation republishes root and subtree, then routes actions by target tree", () => {
    const adapter = new RecordingAdapter();
    const bridge = new AccessibilityBridge(adapter, { autoPoll: false });
    const actions: unknown[] = [];
    bridge.setSource("panel-main", docTree(), geom, (a) => actions.push(a));
    bridge.setSourceFocus("panel-main", true);
    expect(adapter.updates).toHaveLength(3);

    adapter.events.push({ type: "initialTreeRequested" });
    bridge.poll();
    expect(bridge.active).toBe(true);
    // Activation forces a full republish. The graft-introducing root cannot
    // focus the graft yet; after the subtree lands, a second root catches
    // focus up. This ordering is required by accesskit_consumer.
    expect(adapter.updates).toHaveLength(6);
    expect(adapter.updates[3]?.treeId).toBe(ACCESSIBILITY_ROOT_TREE_ID);
    expect(adapter.updates[3]?.focus).toBe(0);
    expect(adapter.updates[4]?.treeId).toBe(accessibilityTreeIdForSource("panel-main"));
    expect(adapter.updates[5]?.treeId).toBe(ACCESSIBILITY_ROOT_TREE_ID);
    expect(adapter.updates[5]?.focus).toBe(1);

    // The first activation response can race accesskit_unix's transition into
    // Pending; the bridge republishes the full graft+subtree set on the next
    // two poll ticks so a dropped first response cannot wedge the adapter.
    bridge.poll();
    expect(adapter.updates).toHaveLength(9);
    bridge.poll();
    expect(adapter.updates).toHaveLength(12);
    bridge.poll();
    expect(adapter.updates).toHaveLength(12);

    adapter.events.push({
      type: "action",
      action: "click",
      targetTree: accessibilityTreeIdForSource("panel-main"),
      targetNode: 3,
    });
    bridge.poll();
    expect(actions).toEqual([{ action: "click", targetTree: accessibilityTreeIdForSource("panel-main"), targetNode: 3, data: undefined }]);
    bridge.dispose();
  });

  it("removing a panel removes its graft from the full root snapshot", () => {
    const adapter = new RecordingAdapter();
    const bridge = new AccessibilityBridge(adapter, { autoPoll: false });
    bridge.setSource("panel-main", docTree(), geom);
    bridge.removeSource("panel-main");
    expect(adapter.updates).toHaveLength(3);
    const root = adapter.updates[2];
    expect(root?.treeId).toBe(ACCESSIBILITY_ROOT_TREE_ID);
    expect(root?.nodes.find(([id]) => id === 0)?.[1].properties.children).toEqual([]);
    bridge.dispose();
  });
});
