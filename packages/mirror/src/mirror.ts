import type { Batch, FormProps, NodeId, Op, SerializedNode, Snapshot } from "./protocol.ts";

const HTML_NS = "http://www.w3.org/1999/xhtml";

export class Mirror {
  private nodes = new Map<NodeId, Node>();
  private lastSeq = 0;
  missing = 0;

  constructor(
    private doc: Document,
    private onGap?: (expected: number, received: number) => void,
  ) {}

  get size(): number {
    return this.nodes.size;
  }

  nodeOf(id: NodeId): Node | undefined {
    return this.nodes.get(id);
  }

  applySnapshot(snapshot: Snapshot): void {
    this.nodes.clear();
    this.lastSeq = 0;
    const root = this.build(snapshot.root);
    const old = this.doc.documentElement;
    if (old) this.doc.replaceChild(root, old);
    else this.doc.appendChild(root);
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
      case "prop": {
        const el = this.nodes.get(op.id) as Element | undefined;
        if (el) applyProps(el, op.props);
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
      for (const [name, value] of Object.entries(node.attrs)) safeSetAttribute(el, name, value);
      for (const child of node.children) el.appendChild(this.build(child));
      if (node.css !== undefined) el.textContent = node.css;
      if (node.props) applyProps(el, node.props);
      out = el;
    }
    this.nodes.set(node.id, out);
    idOf.set(out, node.id);
    return out;
  }

  private unregister(node: Node): void {
    const id = idOf.get(node);
    if (id !== undefined && this.nodes.get(id) === node) this.nodes.delete(id);
    node.childNodes.forEach((child) => this.unregister(child));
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

function applyProps(el: Element, props: FormProps): void {
  if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
    const field = el as HTMLInputElement;
    if (props.value !== undefined) field.value = props.value;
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
