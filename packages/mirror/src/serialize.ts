import type { ElementNode, FormProps, NodeId, SerializedNode, ShadowNode, SheetDef } from "./protocol.ts";

const HTML_NS = "http://www.w3.org/1999/xhtml";
const SKIPPED_TAGS = new Set(["SCRIPT", "NOSCRIPT", "TEMPLATE", "TANDEM-OVERLAY"]);
const URL_ATTRS = new Set(["href", "src", "action", "formaction", "poster", "background", "xlink:href"]);
const CSS_URL = /url\(\s*(['"]?)(.*?)\1\s*\)/g;

export class NodeRegistry {
  private ids = new WeakMap<Node, NodeId>();
  private nodes = new Map<NodeId, WeakRef<Node>>();
  private next = 1;
  private sheetIds = new WeakMap<CSSStyleSheet, number>();
  private nextSheet = 1;
  private newSheets: SheetDef[] = [];

  sheetId(sheet: CSSStyleSheet, base: string): number {
    let id = this.sheetIds.get(sheet);
    if (id !== undefined) return id;
    id = this.nextSheet++;
    this.sheetIds.set(sheet, id);
    let css = "";
    try {
      css = Array.from(sheet.cssRules, (rule) => rewriteCssUrls(rule.cssText, base)).join("\n");
    } catch {
      css = "";
    }
    this.newSheets.push({ id, css });
    return id;
  }

  takeNewSheets(): SheetDef[] {
    const sheets = this.newSheets;
    this.newSheets = [];
    return sheets;
  }

  get(node: Node): NodeId | undefined {
    return this.ids.get(node);
  }

  assign(node: Node): NodeId {
    const id = this.next++;
    this.ids.set(node, id);
    this.nodes.set(id, new WeakRef(node));
    if (id % 10_000 === 0) this.sweep();
    return id;
  }

  forget(node: Node): void {
    const id = this.ids.get(node);
    if (id !== undefined) this.nodes.delete(id);
    this.ids.delete(node);
  }

  private sweep(): void {
    for (const [id, ref] of this.nodes) if (!ref.deref()) this.nodes.delete(id);
  }

  node(id: NodeId): Node | undefined {
    const node = this.nodes.get(id)?.deref();
    if (!node) this.nodes.delete(id);
    return node;
  }
}

export interface SerializeOptions {
  isMasked?: (el: Element) => boolean;
  onShadowRoot?: (root: ShadowRoot) => void;
}

export function defaultIsMasked(el: Element): boolean {
  if (el.closest("[data-private]")) return true;
  if (el.tagName === "INPUT") {
    if ((el as HTMLInputElement).type === "password") return true;
    if ((el.getAttribute("autocomplete") ?? "").startsWith("cc-")) return true;
  }
  return false;
}

export function isSkipped(node: Node): boolean {
  return node.nodeType === Node.ELEMENT_NODE && SKIPPED_TAGS.has((node as Element).tagName);
}

export function isMirrorable(node: Node): boolean {
  const type = node.nodeType;
  if (type === Node.TEXT_NODE || type === Node.COMMENT_NODE) return true;
  return type === Node.ELEMENT_NODE && !isSkipped(node);
}

export function absolutize(value: string, base: string): string {
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("data:")) return value;
  if (/^\s*javascript:/i.test(trimmed)) return "#";
  try {
    return new URL(trimmed, base).href;
  } catch {
    return value;
  }
}

export function rewriteCssUrls(css: string, base: string): string {
  return css.replace(CSS_URL, (match, quote: string, url: string) => {
    if (url.startsWith("data:")) return match;
    return `url(${quote}${absolutize(url, base)}${quote})`;
  });
}

export function rewriteSrcset(value: string, base: string): string {
  const candidates: string[] = [];
  let i = 0;
  while (i < value.length) {
    while (i < value.length && /[\s,]/.test(value[i]!)) i++;
    if (i >= value.length) break;
    const start = i;
    while (i < value.length && !/\s/.test(value[i]!)) i++;
    let url = value.slice(start, i);
    let descriptor = "";
    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "");
    } else {
      const from = i;
      let depth = 0;
      while (i < value.length) {
        const c = value[i]!;
        if (c === "(") depth++;
        else if (c === ")") depth = Math.max(0, depth - 1);
        else if (c === "," && depth === 0) break;
        i++;
      }
      descriptor = value.slice(from, i).trim();
      i++;
    }
    const absolute = absolutize(url, base);
    candidates.push(descriptor ? `${absolute} ${descriptor}` : absolute);
  }
  return candidates.join(", ");
}

export function rewriteAttr(name: string, value: string, base: string): string | null {
  const lower = name.toLowerCase();
  if (lower.startsWith("on")) return null;
  if (lower === "srcset" || lower === "imagesrcset") return rewriteSrcset(value, base);
  if (lower === "style") return rewriteCssUrls(value, base);
  if (URL_ATTRS.has(lower)) return absolutize(value, base);
  return value;
}

export function readAttrs(el: Element, base: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const attr of Array.from(el.attributes)) {
    const value = rewriteAttr(attr.name, attr.value, base);
    if (value !== null) attrs[attr.name] = value;
  }
  if (el.tagName === "META" && (el.getAttribute("http-equiv") ?? "").toLowerCase() === "refresh") {
    delete attrs["content"];
  }
  return attrs;
}

export function readText(node: CharacterData, base: string): string {
  const parent = node.parentElement;
  if (parent?.tagName === "STYLE") return rewriteCssUrls(node.data, base);
  return node.data;
}

function mask(value: string): string {
  return "•".repeat(value.length);
}

export function readProps(el: Element, options: SerializeOptions): FormProps | undefined {
  const masked = (options.isMasked ?? defaultIsMasked)(el);
  if (el.tagName === "INPUT") {
    const input = el as HTMLInputElement;
    if (input.type === "checkbox" || input.type === "radio") return { checked: input.checked };
    if (input.type === "file") return undefined;
    return { value: masked ? mask(input.value) : input.value };
  }
  if (el.tagName === "TEXTAREA") {
    const area = el as HTMLTextAreaElement;
    return { value: masked ? mask(area.value) : area.value };
  }
  if (el.tagName === "SELECT") return { selectedIndex: (el as HTMLSelectElement).selectedIndex };
  if (el.tagName === "VIDEO" || el.tagName === "AUDIO") {
    const media = el as HTMLMediaElement;
    return { currentTime: media.currentTime, paused: media.paused };
  }
  return undefined;
}

export function scriptedCss(el: Element, base: string): string | undefined {
  if (el.tagName !== "STYLE" || el.textContent?.trim()) return undefined;
  const sheet = (el as HTMLStyleElement).sheet;
  if (!sheet || sheet.cssRules.length === 0) return undefined;
  return Array.from(sheet.cssRules, (rule) => rewriteCssUrls(rule.cssText, base)).join("\n");
}

export function serializeNode(
  node: Node,
  registry: NodeRegistry,
  options: SerializeOptions = {},
  visited?: WeakSet<Node>,
): SerializedNode | null {
  if (!isMirrorable(node)) return null;
  const base = node.ownerDocument?.baseURI ?? "";
  const id = registry.assign(node);
  visited?.add(node);

  if (node.nodeType === Node.TEXT_NODE) {
    return { id, t: "text", text: readText(node as Text, base) };
  }
  if (node.nodeType === Node.COMMENT_NODE) {
    return { id, t: "comment", text: (node as Comment).data };
  }

  const el = node as Element;
  const out: ElementNode = {
    id,
    t: "el",
    tag: el.localName,
    attrs: readAttrs(el, base),
    children: [],
  };
  if (el.namespaceURI && el.namespaceURI !== HTML_NS) out.ns = el.namespaceURI;
  for (const child of Array.from(el.childNodes)) {
    const serialized = serializeNode(child, registry, options, visited);
    if (serialized) out.children.push(serialized);
  }
  const props = readProps(el, options);
  if (props) out.props = props;
  const css = scriptedCss(el, base);
  if (css !== undefined) out.css = css;
  if (el.shadowRoot) out.shadow = serializeShadow(el.shadowRoot, registry, options, visited);
  return out;
}

export function adoptedIds(root: DocumentOrShadowRoot, registry: NodeRegistry, base: string): number[] {
  return Array.from(root.adoptedStyleSheets ?? [], (sheet) => registry.sheetId(sheet, base));
}

export function serializeShadow(
  root: ShadowRoot,
  registry: NodeRegistry,
  options: SerializeOptions = {},
  visited?: WeakSet<Node>,
): ShadowNode {
  const base = root.host.ownerDocument.baseURI;
  const id = registry.assign(root);
  visited?.add(root);
  const children: SerializedNode[] = [];
  for (const child of Array.from(root.childNodes)) {
    const serialized = serializeNode(child, registry, options, visited);
    if (serialized) children.push(serialized);
  }
  const out: ShadowNode = { id, children };
  const adopted = adoptedIds(root, registry, base);
  if (adopted.length) out.adopted = adopted;
  options.onShadowRoot?.(root);
  return out;
}

export function composedParent(node: Node): Node | null {
  if (node.parentNode) return node.parentNode;
  return node.nodeType === Node.DOCUMENT_FRAGMENT_NODE && "host" in node ? (node as ShadowRoot).host : null;
}

export function composedContains(ancestor: Node, node: Node): boolean {
  let current: Node | null = node;
  while (current) {
    if (current === ancestor) return true;
    current = composedParent(current);
  }
  return false;
}
