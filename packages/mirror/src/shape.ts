import { isMirrorable, readAttrs, readText } from "./serialize.ts";

export type Shape =
  | { tag: string; attrs: [string, string][]; children: Shape[]; shadow?: Shape[] }
  | { text: string }
  | { comment: string };

export function shapeOf(node: Node, base = node.ownerDocument?.baseURI ?? ""): Shape | null {
  if (!isMirrorable(node)) return null;
  if (node.nodeType === Node.TEXT_NODE) return { text: readText(node as Text, base) };
  if (node.nodeType === Node.COMMENT_NODE) return { comment: (node as Comment).data };
  const el = node as Element;
  const attrs = Object.entries(readAttrs(el, base)).sort(([a], [b]) => (a < b ? -1 : 1));
  const children: Shape[] = [];
  for (const child of Array.from(el.childNodes)) {
    const shape = shapeOf(child, base);
    if (shape) children.push(shape);
  }
  const out: Shape = { tag: el.localName, attrs, children };
  if (el.shadowRoot) {
    out.shadow = Array.from(el.shadowRoot.childNodes).flatMap((child) => {
      const shape = shapeOf(child, base);
      return shape ? [shape] : [];
    });
  }
  return out;
}
