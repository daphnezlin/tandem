import { expect, it } from "vitest";
import fc from "fast-check";
import { pair } from "./helpers.ts";

const TAGS = ["div", "span", "p", "ul", "li", "b", "section"];

type Action =
  | { kind: "append"; target: number; tag: number; text: string }
  | { kind: "insert"; target: number; ref: number; tag: number }
  | { kind: "remove"; target: number }
  | { kind: "move"; target: number; dest: number }
  | { kind: "attr"; target: number; name: string; value: string }
  | { kind: "unattr"; target: number; name: string }
  | { kind: "text"; target: number; text: string }
  | { kind: "script"; target: number };

const index = fc.nat({ max: 1000 });
const attrName = fc.constantFrom("class", "title", "data-x", "data-y");
const action: fc.Arbitrary<Action> = fc.oneof(
  fc.record({ kind: fc.constant("append" as const), target: index, tag: index, text: fc.string({ maxLength: 4 }) }),
  fc.record({ kind: fc.constant("insert" as const), target: index, ref: index, tag: index }),
  fc.record({ kind: fc.constant("remove" as const), target: index }),
  fc.record({ kind: fc.constant("move" as const), target: index, dest: index }),
  fc.record({ kind: fc.constant("attr" as const), target: index, name: attrName, value: fc.string({ maxLength: 4 }) }),
  fc.record({ kind: fc.constant("unattr" as const), target: index, name: attrName }),
  fc.record({ kind: fc.constant("text" as const), target: index, text: fc.string({ maxLength: 4 }) }),
  fc.record({ kind: fc.constant("script" as const), target: index }),
);

function pick<T>(items: T[], i: number): T | undefined {
  return items.length ? items[i % items.length] : undefined;
}

function run(doc: Document, a: Action): void {
  const body = doc.body;
  const elements = [body, ...Array.from(body.querySelectorAll("*"))].filter((e) => e.tagName !== "SCRIPT");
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
      if (!node || !dest || node === dest || node.contains(dest) || dest.tagName === "SCRIPT") return;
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
    case "script": {
      const s = doc.createElement("script");
      s.type = "text/plain";
      s.textContent = "x";
      pick(elements, a.target)!.appendChild(s);
      return;
    }
  }
}

it("mirror always matches the host after random mutation batches", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(fc.array(action, { maxLength: 25 }), { minLength: 1, maxLength: 8 }), async (batches) => {
      const { host, sync, same, mirror, dispose } = await pair(
        `<html><body><div id="a"><p>one</p><p>two</p></div><ul><li>x</li></ul></body></html>`,
      );
      for (const batch of batches) {
        for (const a of batch) run(host, a);
        sync();
        expect(same()).toBe(true);
      }
      expect(mirror.missing).toBe(0);
      dispose();
    }),
    { numRuns: 300 },
  );
}, 120_000);
