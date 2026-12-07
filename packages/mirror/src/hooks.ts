export type HookEvent =
  | { kind: "cssInsert"; target: Element; index: number; rule: string }
  | { kind: "cssDelete"; target: Element; index: number }
  | { kind: "shadow"; target: Element }
  | { kind: "adopted"; target: Document | ShadowRoot };

export const HOOK_EVENT = "tandem-hook";
export const CONTROL_EVENT = "tandem-control";

const INSTALLED = Symbol.for("tandem.hooks");

function claim(win: object, key: symbol): boolean {
  const flags = win as Record<symbol, boolean>;
  if (flags[key]) return false;
  flags[key] = true;
  return true;
}

export function installPageHooks(win: Window & typeof globalThis, emit: (event: HookEvent) => void): void {
  if (!claim(win, INSTALLED)) return;

  const styleOwner = (sheet: CSSStyleSheet): Element | null => {
    const owner = sheet.ownerNode;
    if (!owner || owner.nodeType !== Node.ELEMENT_NODE || (owner as Element).tagName !== "STYLE") return null;
    return owner as Element;
  };

  const sheetProto = win.CSSStyleSheet.prototype;
  const insertRule = sheetProto.insertRule;
  const deleteRule = sheetProto.deleteRule;
  sheetProto.insertRule = function (this: CSSStyleSheet, rule: string, index?: number) {
    const at = insertRule.call(this, rule, index);
    const owner = styleOwner(this);
    if (owner) emit({ kind: "cssInsert", target: owner, index: at, rule: this.cssRules[at]?.cssText ?? rule });
    return at;
  };
  sheetProto.deleteRule = function (this: CSSStyleSheet, index: number) {
    deleteRule.call(this, index);
    const owner = styleOwner(this);
    if (owner) emit({ kind: "cssDelete", target: owner, index });
  };

  const attachShadow = win.Element.prototype.attachShadow;
  win.Element.prototype.attachShadow = function (this: Element, init: ShadowRootInit) {
    const root = attachShadow.call(this, init);
    emit({ kind: "shadow", target: this });
    return root;
  };

  for (const proto of [win.ShadowRoot.prototype, win.Document.prototype]) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, "adoptedStyleSheets");
    if (!descriptor?.set) continue;
    const set = descriptor.set;
    Object.defineProperty(proto, "adoptedStyleSheets", {
      ...descriptor,
      set(this: Document | ShadowRoot, value: CSSStyleSheet[]) {
        set.call(this, value);
        emit({ kind: "adopted", target: this });
      },
    });
  }
}

export function installDispatchingHooks(win: Window & typeof globalThis): void {
  if ((win as unknown as Record<symbol, boolean>)[INSTALLED]) return;
  let active = false;
  win.document.addEventListener(CONTROL_EVENT, (event) => {
    active = (event as CustomEvent).detail === "start";
  });
  installPageHooks(win, (hook) => {
    if (!active) return;
    const { target, kind } = hook;
    const detail =
      kind === "cssInsert"
        ? { kind, index: hook.index, rule: hook.rule }
        : kind === "cssDelete"
          ? { kind, index: hook.index }
          : kind === "adopted" && target.nodeType !== Node.DOCUMENT_NODE
            ? { kind: "adoptedShadow" }
            : { kind };
    const node = kind === "adopted" && target.nodeType !== Node.DOCUMENT_NODE ? (target as ShadowRoot).host : target;
    node.dispatchEvent(new CustomEvent(HOOK_EVENT, { detail: JSON.stringify(detail), bubbles: true, composed: true }));
  });
}
