import fc from "fast-check";
const TAGS = ["div", "span", "p", "ul", "li", "b", "section"];

export type Action =
  | { kind: "append"; target: number; tag: number; text: string }
  | { kind: "insert"; target: number; ref: number; tag: number }
  | { kind: "remove"; target: number }
  | { kind: "move"; target: number; dest: number }
  | { kind: "attr"; target: number; name: string; value: string }
  | { kind: "unattr"; target: number; name: string }
  | { kind: "text"; target: number; text: string }
  | { kind: "script"; target: number }
  | { kind: "shadow"; target: number };

const index = fc.nat({ max: 1000 });
const attrName = fc.constantFrom("class", "title", "data-x", "data-y");
export const action: fc.Arbitrary<Action> = fc.oneof(
  fc.record({ kind: fc.constant("append" as const), target: index, tag: index, text: fc.string({ maxLength: 4 }) }),
  fc.record({ kind: fc.constant("insert" as const), target: index, ref: index, tag: index }),
  fc.record({ kind: fc.constant("remove" as const), target: index }),
  fc.record({ kind: fc.constant("move" as const), target: index, dest: index }),
  fc.record({ kind: fc.constant("attr" as const), target: index, name: attrName, value: fc.string({ maxLength: 4 }) }),
  fc.record({ kind: fc.constant("unattr" as const), target: index, name: attrName }),
  fc.record({ kind: fc.constant("text" as const), target: index, text: fc.string({ maxLength: 4 }) }),
  fc.record({ kind: fc.constant("script" as const), target: index }),
  fc.record({ kind: fc.constant("shadow" as const), target: index }),
);

const SHADOW_HOSTS = new Set(["DIV", "SPAN", "P", "SECTION"]);

function allElements(root: Element | ShadowRoot): Element[] {
  const out: Element[] = [];
  for (const el of Array.from(root.querySelectorAll("*"))) {
    out.push(el);
    if (el.shadowRoot) out.push(...allElements(el.shadowRoot));
  }
  return out;
}

function pick<T>(items: T[], i: number): T | undefined {
  return items.length ? items[i % items.length] : undefined;
}

export function run(doc: Document, a: Action): void {
  const body = doc.body;
  const elements = [body, ...allElements(body)].filter((e) => e.tagName !== "SCRIPT");
  const nodes: ChildNode[] = [
    ...elements.filter((e) => e !== body),
    ...elements.flatMap((e) => Array.from(e.childNodes).filter((n) => n.nodeType === Node.TEXT_NODE)),
  ];
  switch (a.kind) {
    case "append": {
      const el = doc.createElement(TAGS[a.tag % TAGS.length]!);
      if (a.text) el.textContent = a.text;
      pick(elements, a.target)!.appendChild(el);
      return;
    }
    case "insert": {
      const parent = pick(elements, a.target)!;
      const ref = pick(Array.from(parent.childNodes), a.ref) ?? null;
      parent.insertBefore(doc.createElement(TAGS[a.tag % TAGS.length]!), ref);
      return;
    }
    case "remove":
      pick(nodes, a.target)?.remove();
      return;
    case "move": {
      const node = pick(nodes, a.target);
      const dest = pick(elements, a.dest);
      if (!node || !dest || node === dest || dest.tagName === "SCRIPT") return;
      let up: Node | null = dest;
      while (up) {
        if (up === node) return;
        up = up.parentNode ?? (up as ShadowRoot).host ?? null;
      }
      dest.appendChild(node);
      return;
    }
    case "attr":
      pick(elements, a.target)!.setAttribute(a.name, a.value);
      return;
    case "unattr":
      pick(elements, a.target)!.removeAttribute(a.name);
      return;
    case "text": {
      const texts = nodes.filter((n): n is Text => n.nodeType === Node.TEXT_NODE);
      const t = pick(texts, a.target);
      if (t) t.data = a.text;
      else pick(elements, a.target)!.appendChild(doc.createTextNode(a.text));
      return;
    }
    case "shadow": {
      const candidates = elements.filter((e) => SHADOW_HOSTS.has(e.tagName) && !e.shadowRoot);
      const hostEl = pick(candidates, a.target);
      if (!hostEl) return;
      const root = hostEl.attachShadow({ mode: "open" });
      root.appendChild(doc.createElement("span")).textContent = "s";
      return;
    }
    case "script": {
      const s = doc.createElement("script");
      s.type = "text/plain";
      s.textContent = "x";
      pick(elements, a.target)!.appendChild(s);
      return;
    }
  }
}

