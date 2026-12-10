import type { NodeId } from "./protocol.ts";
import { composedParent } from "./serialize.ts";

export type ScrollPosition = { id: NodeId | null; top: number; y: number };

const SAMPLES = [0.05, 0.2, 0.35, 0.5, 0.65, 0.8];

function pinned(el: Element): boolean {
  const view = el.ownerDocument.defaultView;
  if (!view) return false;
  for (let node: Element | null = el; node; node = node.parentElement) {
    const position = view.getComputedStyle(node).position;
    if (position === "fixed" || position === "sticky") return true;
  }
  return false;
}

export function scrollPosition(doc: Document, idOf: (node: Node) => NodeId | undefined): ScrollPosition {
  const view = doc.defaultView!;
  const y = view.scrollY;
  for (const fraction of SAMPLES) {
    let hit: Node | null = doc.elementFromPoint(view.innerWidth / 2, view.innerHeight * fraction);
    if (!hit || hit === doc.documentElement || hit === doc.body || pinned(hit as Element)) continue;
    while (hit && idOf(hit) === undefined) hit = composedParent(hit);
    if (!hit || hit.nodeType !== Node.ELEMENT_NODE) continue;
    const id = idOf(hit)!;
    return { id, top: (hit as Element).getBoundingClientRect().top, y };
  }
  return { id: null, top: 0, y };
}

export function applyScrollPosition(doc: Document, position: ScrollPosition, nodeOf: (id: NodeId) => Node | undefined): void {
  const view = doc.defaultView!;
  const raw = () => view.scrollTo({ top: position.y, behavior: "instant" });
  if (position.y <= 1) return raw();
  const target = position.id === null ? undefined : nodeOf(position.id);
  if (target?.nodeType !== Node.ELEMENT_NODE || !(target as Element).isConnected) return raw();
  const rect = (target as Element).getBoundingClientRect();
  if (!rect.width && !rect.height) return raw();
  const anchored = view.scrollY + rect.top - position.top;
  if (Math.abs(anchored - position.y) > Math.max(1000, position.y / 2)) return raw();
  view.scrollTo({ top: anchored, behavior: "instant" });
}
