import { expect, it } from "vitest";
import { pair } from "./helpers.ts";
import { run, type Action } from "./actions.ts";

const cases: Record<string, Action[][]> = {
  "node moved into a newly added subtree": [
    [
      { kind: "insert", target: 0, ref: 0, tag: 0 },
      { kind: "move", target: 1, dest: 50 },
    ],
  ],
  "host moved while its child gets a shadow root": [
    [{ kind: "shadow", target: 0 }],
    [
      { kind: "shadow", target: 0 },
      { kind: "move", target: 0, dest: 0 },
    ],
  ],
  "light dom child of a new shadow host gets its own shadow root": [
    [{ kind: "insert", target: 0, ref: 0, tag: 0 }],
    [
      { kind: "shadow", target: 973 },
      { kind: "shadow", target: 98 },
    ],
  ],
};

for (const [name, batches] of Object.entries(cases)) {
  it(name, async () => {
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
  });
}
