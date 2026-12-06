import { expect, it } from "vitest";
import fc from "fast-check";
import { pair } from "./helpers.ts";
import { action, run } from "./actions.ts";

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
