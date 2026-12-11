import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { action, run } from "./actions.ts";
import { pair } from "./helpers.ts";

const section = (i: number) =>
  `<section id="s${i}" style="height:150px"><h2>section ${i}</h2><p>text <b>${i}</b></p><ul><li>a</li><li>b</li></ul></section>`;
const tall = `<html><head><style>p { color: red }</style></head><body><div id="a"><p>one</p><p>two</p></div><ul><li>x</li></ul>${Array.from({ length: 12 }, (_, i) => section(i)).join("")}</body></html>`;

describe("splitting the snapshot", () => {
  it("sends far away content separately and still rebuilds the same page", async () => {
    const { same, snapshot, fills, mirror, dispose } = await pair(tall, { split: true, height: 100 });
    expect(fills.length).toBeGreaterThan(0);
    const first = JSON.stringify(snapshot).length;
    const rest = JSON.stringify(fills).length;
    expect(rest).toBeGreaterThan(first);
    expect(same()).toBe(true);
    expect(mirror.missing).toBe(0);
    dispose();
  });

  it("keeps the head and everything on screen in the first part", async () => {
    const { snapshot, fills, recorder, host, dispose } = await pair(tall, { split: true, height: 100 });
    const deferred = new Set(fills.map((fill) => fill.parent));
    expect(deferred.has(recorder.registry.get(host.head)!)).toBe(false);
    expect(deferred.has(recorder.registry.get(host.getElementById("a")!)!)).toBe(false);
    expect(deferred.has(recorder.registry.get(host.getElementById("s11")!)!)).toBe(true);
    expect(JSON.stringify(snapshot)).toContain("color: red");
    dispose();
  });

  it("matches the host after random mutation batches on top of a split snapshot", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.array(action, { maxLength: 25 }), { minLength: 1, maxLength: 6 }), async (batches) => {
        const { host, sync, same, mirror, dispose } = await pair(tall, { split: true, height: 100 });
        expect(same()).toBe(true);
        for (const batch of batches) {
          for (const a of batch) run(host, a);
          sync();
          expect(same()).toBe(true);
        }
        expect(mirror.missing).toBe(0);
        dispose();
      }),
      { numRuns: 200 },
    );
  }, 120_000);
});
