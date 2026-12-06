import type { Batch, BatchStats, ElementNode, Op, Snapshot } from "./protocol.ts";
import {
  NodeRegistry,
  adoptedIds,
  composedContains,
  composedParent,
  rewriteCssUrls,
  serializeShadow,
  isMirrorable,
  readProps,
  readText,
  rewriteAttr,
  serializeNode,
  type SerializeOptions,
} from "./serialize.ts";

export interface RecorderOptions extends SerializeOptions {
  onBatch?: (batch: Batch, stats: BatchStats) => void;
  schedule?: (flush: () => void) => void;
}

const defaultSchedule = (flush: () => void) => {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    flush();
  };
  requestAnimationFrame(run);
  setTimeout(run, 100);
};

export class ChangeRecorder {
  readonly registry = new NodeRegistry();
  private observer: MutationObserver;
  private pending: MutationRecord[] = [];
  private dirtyProps = new Set<Element>();
  private cssOps: { el: Element; op: { k: "cssInsert"; index: number; rule: string } | { k: "cssDelete"; index: number } }[] = [];
  private scheduled = false;
  private seq = 0;
  private root: Element | null = null;
  private pendingShadows = new Set<Element>();
  private pendingAdopted = new Set<Document | ShadowRoot>();
  private serializeOptions: RecorderOptions;

  constructor(
    private doc: Document,
    private options: RecorderOptions = {},
  ) {
    this.serializeOptions = { ...options, onShadowRoot: (root) => this.observe(root) };
    this.observer = new MutationObserver((records) => {
      this.pending.push(...records);
      this.scheduleFlush();
    });
  }

  private observe(target: Node): void {
    this.observer.observe(target, { subtree: true, childList: true, attributes: true, characterData: true });
  }

  start(): Snapshot {
    const root = this.doc.documentElement;
    this.root = root;
    watchPage(this.doc).add(this);
    const serialized = serializeNode(root, this.registry, this.serializeOptions) as ElementNode;
    this.observe(root);
    const adopted = adoptedIds(this.doc, this.registry, this.doc.baseURI);
    const sheets = this.registry.takeNewSheets();
    for (const type of MEDIA_EVENTS) this.doc.addEventListener(type, this.onInput, true);
    const view = this.doc.defaultView;
    return {
      url: this.doc.URL,
      root: serialized,
      ...(sheets.length ? { sheets } : {}),
      ...(adopted.length ? { adopted } : {}),
      viewport: { width: view?.innerWidth ?? 0, height: view?.innerHeight ?? 0 },
    };
  }

  stop(): void {
    this.observer.disconnect();
    for (const type of MEDIA_EVENTS) this.doc.removeEventListener(type, this.onInput, true);
    watchPage(this.doc).delete(this);
    this.pendingShadows.clear();
    this.pendingAdopted.clear();
    this.cssOps = [];
    this.pending = [];
    this.dirtyProps.clear();
  }

  private onInput = (event: Event) => {
    const target = event.target as Node | null;
    if (target && target.nodeType === Node.ELEMENT_NODE) {
      this.dirtyProps.add(target as Element);
      this.scheduleFlush();
    }
  };

  onCssChange(el: Element, op: { k: "cssInsert"; index: number; rule: string } | { k: "cssDelete"; index: number }): void {
    this.cssOps.push({ el, op });
    this.scheduleFlush();
  }

  onShadowAttached(host: Element): void {
    this.pendingShadows.add(host);
    this.scheduleFlush();
  }

  onAdoptedChange(root: Document | ShadowRoot): void {
    this.pendingAdopted.add(root);
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    (this.options.schedule ?? defaultSchedule)(() => {
      this.scheduled = false;
      this.flush();
    });
  }

  private inDocument(node: Node): boolean {
    return this.root !== null && node.isConnected && node.getRootNode({ composed: true }) === this.doc;
  }

  flush(): Batch | null {
    const records = this.pending.concat(this.observer.takeRecords());
    this.pending = [];
    if (
      records.length === 0 &&
      this.dirtyProps.size === 0 &&
      this.cssOps.length === 0 &&
      this.pendingShadows.size === 0 &&
      this.pendingAdopted.size === 0
    ) {
      return null;
    }

    const registry = this.registry;
    const base = this.doc.baseURI;
    const added = new Set<Node>();
    const removed = new Set<Node>();
    const attrChanges = new Map<Element, Set<string>>();
    const textChanges = new Set<Node>();
    let changes = this.dirtyProps.size + this.cssOps.length;

    for (const record of records) {
      changes += record.type === "childList" ? record.addedNodes.length + record.removedNodes.length : 1;
      if (record.type === "childList") {
        record.removedNodes.forEach((n) => removed.add(n));
        record.addedNodes.forEach((n) => added.add(n));
      } else if (record.type === "attributes") {
        const el = record.target as Element;
        let names = attrChanges.get(el);
        if (!names) attrChanges.set(el, (names = new Set()));
        names.add(record.attributeName!);
      } else {
        textChanges.add(record.target);
      }
    }

    const ops: Op[] = [];
    const removedIds = new Set<number>();

    const emitRemove = (node: Node) => {
      const id = registry.get(node);
      if (id === undefined || removedIds.has(id)) return;
      removedIds.add(id);
      ops.push({ k: "remove", id });
      registry.forget(node);
    };

    for (const node of removed) emitRemove(node);

    const candidates: Node[] = [];
    for (const node of added) {
      if (!this.inDocument(node) || !isMirrorable(node)) continue;
      if (hasSkippedAncestor(node, this.root!)) continue;
      candidates.push(node);
    }
    const roots = candidates.filter(
      (node) => !candidates.some((other) => other !== node && composedContains(other, node)),
    );
    roots.sort((a, b) =>
      a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? 1 : -1,
    );

    const fresh = new WeakSet<Node>();
    const shadowHosts = Array.from(this.pendingShadows).filter(
      (host) => host.shadowRoot && this.inDocument(host) && registry.get(host.shadowRoot) === undefined,
    );
    for (const host of shadowHosts) {
      const shadowRoot = host.shadowRoot;
      if (!shadowRoot || hasFreshAncestor(host, fresh) || !this.inDocument(host)) continue;
      if (roots.some((root) => composedContains(root, host))) continue;
      if (shadowHosts.some((other) => other !== host && composedContains(other.shadowRoot!, host))) continue;
      const hostId = registry.get(host);
      if (hostId === undefined || registry.get(shadowRoot) !== undefined) continue;
      ops.push({ k: "shadow", host: hostId, node: serializeShadow(shadowRoot, registry, this.serializeOptions, fresh) });
    }
    this.pendingShadows.clear();

    for (const node of roots) {
      if (hasFreshAncestor(node, fresh)) continue;
      emitRemove(node);
      const parentId = node.parentNode ? registry.get(node.parentNode) : undefined;
      if (parentId === undefined) continue;
      let sibling = node.nextSibling;
      while (sibling && (registry.get(sibling) === undefined || !isMirrorable(sibling))) {
        sibling = sibling.nextSibling;
      }
      const serialized = serializeNode(node, registry, this.serializeOptions, fresh);
      if (!serialized) continue;
      ops.push({
        k: "add",
        parent: parentId,
        before: sibling ? registry.get(sibling)! : null,
        node: serialized,
      });
    }

    for (const [el, names] of attrChanges) {
      if (fresh.has(el) || !this.inDocument(el)) continue;
      const id = registry.get(el);
      if (id === undefined) continue;
      for (const name of names) {
        const raw = el.getAttribute(name);
        if (raw === null) {
          ops.push({ k: "attr", id, name, value: null });
          continue;
        }
        const value = rewriteAttr(name, raw, base);
        if (value !== null) ops.push({ k: "attr", id, name, value });
      }
    }

    for (const node of textChanges) {
      if (fresh.has(node) || !this.inDocument(node)) continue;
      const id = registry.get(node);
      if (id === undefined) continue;
      const text =
        node.nodeType === Node.TEXT_NODE ? readText(node as Text, base) : (node as CharacterData).data;
      ops.push({ k: "text", id, text });
    }

    for (const el of this.dirtyProps) {
      if (fresh.has(el) || !this.inDocument(el)) continue;
      const id = registry.get(el);
      const props = readProps(el, this.options);
      if (id !== undefined && props) ops.push({ k: "prop", id, props });
    }
    this.dirtyProps.clear();

    for (const { el, op } of this.cssOps) {
      if (!this.inDocument(el) || (fresh.has(el) && !el.textContent?.trim())) continue;
      const id = registry.get(el);
      if (id === undefined) continue;
      ops.push(op.k === "cssInsert" ? { k: "cssInsert", id, index: op.index, rule: rewriteCssUrls(op.rule, base) } : { k: "cssDelete", id, index: op.index });
    }
    this.cssOps = [];

    for (const target of this.pendingAdopted) {
      if (target.nodeType === Node.DOCUMENT_NODE) {
        ops.push({ k: "adopted", id: null, sheets: adoptedIds(target, registry, base) });
        continue;
      }
      const shadowRoot = target as ShadowRoot;
      if (fresh.has(shadowRoot) || !this.inDocument(shadowRoot.host)) continue;
      const id = registry.get(shadowRoot);
      if (id !== undefined) ops.push({ k: "adopted", id, sheets: adoptedIds(shadowRoot, registry, base) });
    }
    this.pendingAdopted.clear();

    const sheets = registry.takeNewSheets();
    if (sheets.length) ops.unshift({ k: "sheets", sheets });

    if (ops.length === 0) return null;
    const batch: Batch = { seq: ++this.seq, ops };
    this.options.onBatch?.(batch, { records: records.length, changes, ops: ops.length });
    return batch;
  }
}

const MEDIA_EVENTS = ["input", "change", "play", "pause", "seeked"];

const watchers = new WeakMap<Window, Set<ChangeRecorder>>();

function watchPage(doc: Document): Set<ChangeRecorder> {
  const win = doc.defaultView as (Window & typeof globalThis) | null;
  if (!win) return new Set();
  let recorders = watchers.get(win);
  if (recorders) return recorders;
  const active = new Set<ChangeRecorder>();
  recorders = active;
  watchers.set(win, active);
  const proto = win.CSSStyleSheet.prototype;
  const insertRule = proto.insertRule;
  const deleteRule = proto.deleteRule;
  const notify = (sheet: CSSStyleSheet, op: { k: "cssInsert"; index: number; rule: string } | { k: "cssDelete"; index: number }) => {
    const owner = sheet.ownerNode;
    if (!owner || owner.nodeType !== Node.ELEMENT_NODE || (owner as Element).tagName !== "STYLE") return;
    for (const recorder of active) recorder.onCssChange(owner as Element, op);
  };
  proto.insertRule = function (this: CSSStyleSheet, rule: string, index?: number) {
    const at = insertRule.call(this, rule, index);
    notify(this, { k: "cssInsert", index: at, rule: this.cssRules[at]?.cssText ?? rule });
    return at;
  };
  proto.deleteRule = function (this: CSSStyleSheet, index: number) {
    deleteRule.call(this, index);
    notify(this, { k: "cssDelete", index });
  };
  const attachShadow = win.Element.prototype.attachShadow;
  win.Element.prototype.attachShadow = function (this: Element, init: ShadowRootInit) {
    const root = attachShadow.call(this, init);
    for (const recorder of active) recorder.onShadowAttached(this);
    return root;
  };
  for (const target of [win.ShadowRoot.prototype, win.Document.prototype]) {
    const descriptor = Object.getOwnPropertyDescriptor(target, "adoptedStyleSheets");
    if (!descriptor?.set || !descriptor.get) continue;
    const set = descriptor.set;
    Object.defineProperty(target, "adoptedStyleSheets", {
      ...descriptor,
      set(this: Document | ShadowRoot, value: CSSStyleSheet[]) {
        set.call(this, value);
        for (const recorder of active) recorder.onAdoptedChange(this);
      },
    });
  }
  return active;
}

function hasFreshAncestor(node: Node, fresh: WeakSet<Node>): boolean {
  let current: Node | null = node;
  while (current) {
    if (fresh.has(current)) return true;
    current = composedParent(current);
  }
  return false;
}

function hasSkippedAncestor(node: Node, root: Element): boolean {
  let current = composedParent(node);
  while (current && current !== root) {
    if (current.nodeType === Node.ELEMENT_NODE && !isMirrorable(current)) return true;
    current = composedParent(current);
  }
  return false;
}
