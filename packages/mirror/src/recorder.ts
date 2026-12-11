import { CONTROL_EVENT, HOOK_EVENT, installPageHooks, type HookEvent } from "./hooks.ts";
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
  hooks?: "patch" | "events";
  onBatch?: (batch: Batch, stats: BatchStats) => void;
  schedule?: (flush: () => void) => void;
}

const defaultSchedule = (doc: Document) => {
  const channel = new MessageChannel();
  let pending: (() => void) | null = null;
  channel.port1.onmessage = () => {
    const run = pending;
    pending = null;
    run?.();
  };
  return (flush: () => void) => {
    let done = false;
    const run = () => {
      if (done) return;
      done = true;
      doc.removeEventListener("visibilitychange", run);
      flush();
    };
    if (doc.visibilityState === "hidden") {
      pending = run;
      channel.port2.postMessage(null);
      return;
    }
    doc.addEventListener("visibilitychange", run);
    requestAnimationFrame(run);
    setTimeout(run, 100);
  };
};

export class ChangeRecorder {
  readonly registry = new NodeRegistry();
  private observer: MutationObserver;
  private pending: MutationRecord[] = [];
  private dirtyProps = new Set<Element>();
  private cssOps: { el: Element; op: { k: "cssInsert"; index: number; rule: string } | { k: "cssDelete"; index: number } }[] = [];
  private scheduled = false;
  private scheduler: ((flush: () => void) => void) | null = null;
  private since: number | null = null;
  private seq = 0;
  private root: Element | null = null;
  private pendingShadows = new Set<Element>();
  private pendingAdopted = new Set<Document | ShadowRoot>();
  private serializeOptions: RecorderOptions;

  constructor(
    private doc: Document,
    private options: RecorderOptions = {},
  ) {
    this.serializeOptions = {
      ...options,
      onShadowRoot: (root) => {
        this.observe(root);
        options.onShadowRoot?.(root);
      },
    };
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
    if (this.options.hooks === "events") {
      this.doc.addEventListener(HOOK_EVENT, this.onHookEvent, true);
      this.doc.dispatchEvent(new CustomEvent(CONTROL_EVENT, { detail: "start" }));
    } else {
      patchedRecorders(this.doc).add(this);
    }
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
    if (this.options.hooks === "events") {
      this.doc.removeEventListener(HOOK_EVENT, this.onHookEvent, true);
      this.doc.dispatchEvent(new CustomEvent(CONTROL_EVENT, { detail: "stop" }));
    } else {
      patchedRecorders(this.doc).delete(this);
    }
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

  onHook(event: HookEvent): void {
    if (event.kind === "cssInsert") this.onCssChange(event.target, { k: "cssInsert", index: event.index, rule: event.rule });
    else if (event.kind === "cssDelete") this.onCssChange(event.target, { k: "cssDelete", index: event.index });
    else if (event.kind === "shadow") this.onShadowAttached(event.target);
    else this.onAdoptedChange(event.target);
  }

  private onHookEvent = (event: Event) => {
    const target = event.composedPath()[0] as Node | undefined;
    const raw = (event as CustomEvent).detail;
    if (!target || typeof raw !== "string") return;
    const detail = JSON.parse(raw) as { kind: string; index?: number; rule?: string };
    if (detail.kind === "cssInsert") this.onCssChange(target as Element, { k: "cssInsert", index: detail.index!, rule: detail.rule! });
    else if (detail.kind === "cssDelete") this.onCssChange(target as Element, { k: "cssDelete", index: detail.index! });
    else if (detail.kind === "shadow") this.onShadowAttached(target as Element);
    else if (detail.kind === "adoptedShadow") {
      const root = (target as Element).shadowRoot;
      if (root) this.onAdoptedChange(root);
    } else if (detail.kind === "adopted") this.onAdoptedChange(this.doc);
  };

  onShadowAttached(host: Element): void {
    this.pendingShadows.add(host);
    this.scheduleFlush();
  }

  onAdoptedChange(root: Document | ShadowRoot): void {
    this.pendingAdopted.add(root);
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    this.since ??= Date.now();
    if (this.scheduled) return;
    this.scheduled = true;
    this.scheduler ??= this.options.schedule ?? defaultSchedule(this.doc);
    this.scheduler(() => {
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
    const since = this.since ?? Date.now();
    this.since = null;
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
    this.options.onBatch?.(batch, { records: records.length, changes, ops: ops.length, since });
    return batch;
  }
}

const MEDIA_EVENTS = ["input", "change", "play", "pause", "seeked"];

const recordersByWindow = new WeakMap<object, Set<ChangeRecorder>>();

function patchedRecorders(doc: Document): Set<ChangeRecorder> {
  const win = doc.defaultView as (Window & typeof globalThis) | null;
  if (!win) return new Set();
  let recorders = recordersByWindow.get(win);
  if (!recorders) {
    const active = new Set<ChangeRecorder>();
    recorders = active;
    recordersByWindow.set(win, active);
    installPageHooks(win, (event) => {
      for (const recorder of active) recorder.onHook(event);
    });
  }
  return recorders;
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
