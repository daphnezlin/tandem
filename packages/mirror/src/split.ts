import type { NodeId, SerializedNode, Snapshot } from "./protocol.ts";

export type Fill = { parent: NodeId; children: SerializedNode[] };

const KEEP_WHOLE = new Set(["HEAD", "STYLE", "SVG", "svg", "SELECT", "TEXTAREA"]);

export function splitSnapshot(snapshot: Snapshot, nodeOf: (id: NodeId) => Node | undefined, view: Window): Fill[] {
  const fills: Fill[] = [];
  const above = -view.innerHeight;
  const below = view.innerHeight * 2;

  const offscreen = (el: Element) => {
    const box = el.getBoundingClientRect();
    if (!box.width && !box.height) return false;
    return box.top > below || box.bottom < above;
  };

  const visit = (node: SerializedNode) => {
    if (node.t !== "el" || !node.children.length || KEEP_WHOLE.has(node.tag)) return;
    const el = nodeOf(node.id);
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return;
    if (offscreen(el as Element)) {
      fills.push({ parent: node.id, children: node.children });
      node.children = [];
      return;
    }
    for (const child of node.children) visit(child);
  };

  visit(snapshot.root);
  return fills;
}
