import type { Fill } from "./split.ts";
import type { Batch, FormProps, NodeId, Op, SerializedNode, ShadowNode, SheetDef, Snapshot } from "./protocol.ts";

const HTML_NS = "http://www.w3.org/1999/xhtml";

export class Mirror {
  private nodes = new Map<NodeId, Node>();
  private sheets = new Map<number, CSSStyleSheet>();
  private lastSeq = 0;
  missing = 0;

  constructor(
    private doc: Document,
    private onGap?: (expected: number, received: number) => void,
    private keepLocalValue?: (el: Element) => boolean,
    private isolateFrames = false,
  ) {}

  private loadsPage(el: Element, name: string): boolean {
    return this.isolateFrames && (name === "src" || name === "srcdoc" || name === "sandbox") && (el.tagName === "IFRAME" || el.tagName === "FRAME");
  }

  idFor(node: Node): NodeId | undefined {
    const id = idOf.get(node);
    return id !== undefined && this.nodes.get(id) === node ? id : undefined;
  }

  get size(): number {
    return this.nodes.size;
  }

  nodeOf(id: NodeId): Node | undefined {
    return this.nodes.get(id);
  }

  applySnapshot(snapshot: Snapshot): void {
    this.nodes.clear();
    this.sheets.clear();
    this.lastSeq = 0;
    this.defineSheets(snapshot.sheets ?? []);
    const root = this.build(snapshot.root);
    const old = this.doc.documentElement;
    if (old) this.doc.replaceChild(root, old);
    else this.doc.appendChild(root);
    this.doc.adoptedStyleSheets = this.sheetList(snapshot.adopted ?? []);
  }

  applyFills(fills: Fill[]): void {
    for (const fill of fills) {
      const parent = this.nodes.get(fill.parent);
      if (!parent) {
        this.missing++;
        continue;
      }
      for (const child of fill.children) parent.appendChild(this.build(child));
    }
  }

  applyBatch(batch: Batch): boolean {
    if (batch.seq !== this.lastSeq + 1) {
      this.onGap?.(this.lastSeq + 1, batch.seq);
      return false;
    }
    for (const op of batch.ops) this.apply(op);
    this.lastSeq = batch.seq;
    return true;
  }

  private apply(op: Op): void {
    switch (op.k) {
      case "add": {
        const parent = this.nodes.get(op.parent);
        if (!parent) {
          this.missing++;
          return;
        }
        const before = op.before === null ? null : (this.nodes.get(op.before) ?? null);
        if (op.before !== null && !before) this.missing++;
        parent.insertBefore(this.build(op.node), before);
        return;
      }
      case "remove": {
        const node = this.nodes.get(op.id);
        if (!node) return;
        node.parentNode?.removeChild(node);
        this.unregister(node);
        return;
      }
      case "attr": {
        const el = this.nodes.get(op.id) as Element | undefined;
        if (!el) {
          this.missing++;
          return;
        }
        if (this.loadsPage(el, op.name)) return;
        if (op.value === null) el.removeAttribute(op.name);
        else safeSetAttribute(el, op.name, op.value);
        return;
      }
      case "text": {
        const node = this.nodes.get(op.id) as CharacterData | undefined;
        if (!node) {
          this.missing++;
          return;
        }
        node.data = op.text;
        return;
      }
      case "cssInsert": {
        const sheet = (this.nodes.get(op.id) as HTMLStyleElement | undefined)?.sheet;
        if (!sheet) {
          this.missing++;
          return;
        }
        try {
          sheet.insertRule(op.rule, Math.min(op.index, sheet.cssRules.length));
        } catch {
          sheet.insertRule("x-skipped{}", Math.min(op.index, sheet.cssRules.length));
        }
        return;
      }
      case "cssDelete": {
        const sheet = (this.nodes.get(op.id) as HTMLStyleElement | undefined)?.sheet;
        if (sheet && op.index < sheet.cssRules.length) sheet.deleteRule(op.index);
        return;
      }
      case "sheets":
        this.defineSheets(op.sheets);
        return;
      case "shadow": {
        const host = this.nodes.get(op.host) as Element | undefined;
        if (host) this.attachShadow(host, op.node);
        else this.missing++;
        return;
      }
      case "adopted": {
        const target = op.id === null ? this.doc : (this.nodes.get(op.id) as ShadowRoot | undefined);
        if (target) target.adoptedStyleSheets = this.sheetList(op.sheets);
        else this.missing++;
        return;
      }
      case "prop": {
        const el = this.nodes.get(op.id) as Element | undefined;
        if (el) applyProps(el, op.props, this.keepLocalValue?.(el) ?? false);
        else this.missing++;
        return;
      }
    }
  }

  private build(node: SerializedNode): Node {
    let out: Node;
    if (node.t === "text") {
      out = this.doc.createTextNode(node.text);
    } else if (node.t === "comment") {
      out = this.doc.createComment(node.text);
    } else {
      const el = this.doc.createElementNS(node.ns ?? HTML_NS, node.tag);
      for (const [name, value] of Object.entries(node.attrs)) if (!this.loadsPage(el, name)) safeSetAttribute(el, name, value);
      for (const child of node.children) el.appendChild(this.build(child));
      if (node.css !== undefined) el.textContent = node.css;
      if (node.shadow) this.attachShadow(el, node.shadow);
      if (node.props) applyProps(el, node.props);
      out = el;
    }
    this.nodes.set(node.id, out);
    idOf.set(out, node.id);
    return out;
  }

  private attachShadow(host: Element, shadow: ShadowNode): void {
    let root: ShadowRoot;
    try {
      root = host.shadowRoot ?? host.attachShadow({ mode: "open" });
    } catch {
      this.missing++;
      return;
    }
    root.replaceChildren(...shadow.children.map((child) => this.build(child)));
    if (shadow.adopted) root.adoptedStyleSheets = this.sheetList(shadow.adopted);
    this.nodes.set(shadow.id, root);
    idOf.set(root, shadow.id);
  }

  private defineSheets(defs: SheetDef[]): void {
    const SheetClass = (this.doc.defaultView as (Window & typeof globalThis) | null)?.CSSStyleSheet ?? CSSStyleSheet;
    for (const def of defs) {
      const sheet = new SheetClass();
      try {
        sheet.replaceSync(def.css);
      } catch {
        continue;
      }
      this.sheets.set(def.id, sheet);
    }
  }

  private sheetList(ids: number[]): CSSStyleSheet[] {
    return ids.flatMap((id) => {
      const sheet = this.sheets.get(id);
      return sheet ? [sheet] : [];
    });
  }

  private unregister(node: Node): void {
    const id = idOf.get(node);
    if (id !== undefined && this.nodes.get(id) === node) this.nodes.delete(id);
    node.childNodes.forEach((child) => this.unregister(child));
    const shadow = (node as Element).shadowRoot;
    if (shadow) this.unregister(shadow);
  }
}

const idOf = new WeakMap<Node, NodeId>();

function safeSetAttribute(el: Element, name: string, value: string): void {
  try {
    if (name.startsWith("xlink:")) {
      el.setAttributeNS("http://www.w3.org/1999/xlink", name, value);
    } else {
      el.setAttribute(name, value);
    }
  } catch {
    return;
  }
}

function applyProps(el: Element, props: FormProps, keepValue = false): void {
  if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
    const field = el as HTMLInputElement;
    if (props.value !== undefined && !keepValue) field.value = props.value;
    if (props.checked !== undefined && el.tagName === "INPUT") field.checked = props.checked;
  } else if (el.tagName === "SELECT" && props.selectedIndex !== undefined) {
    (el as HTMLSelectElement).selectedIndex = props.selectedIndex;
  } else if (el.tagName === "VIDEO" || el.tagName === "AUDIO") {
    const media = el as HTMLMediaElement;
    media.muted = true;
    const tolerance = props.paused ? 0.001 : 0.25;
    if (props.currentTime !== undefined && Math.abs(media.currentTime - props.currentTime) > tolerance) {
      media.currentTime = props.currentTime;
    }
    if (props.paused === true) media.pause();
    else if (props.paused === false) media.play().catch(() => {});
  }
}
