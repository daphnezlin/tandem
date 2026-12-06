import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium, type Page } from "playwright";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import type { Batch, BatchStats, Snapshot } from "@tandem/mirror";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const args = process.argv.slice(2);
const flag = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
};
const sitesFile = flag("sites", here("./sites.txt"));
const activitySeconds = Number(flag("seconds", "10"));
const viewport = { width: 1280, height: 800 };

const sites = readFileSync(sitesFile, "utf8")
  .split("\n")
  .map((s) => s.trim())
  .filter((s) => s && !s.startsWith("#"));

const bundle = await build({
  entryPoints: [here("../packages/mirror/src/index.ts")],
  bundle: true,
  format: "iife",
  globalName: "Tandem",
  write: false,
  target: "es2022",
});
const library = bundle.outputFiles[0]!.text;

interface Result {
  url: string;
  ok: boolean;
  error?: string;
  nodes?: number;
  serializeMs?: number;
  snapshotKB?: number;
  snapshotGzipKB?: number;
  records?: number;
  ops?: number;
  batches?: number;
  opsKBPerMin?: number;
  opsGzipKBPerMin?: number;
  missing?: number;
  fidelity?: number;
}

const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined,
});

async function inject(page: Page) {
  await page.addScriptTag({ content: `globalThis.__name ??= (f) => f;\n${library}` });
}

async function measure(url: string): Promise<Result> {
  const context = await browser.newContext({ viewport, bypassCSP: true });
  try {
    const host = await context.newPage();
    await host.goto(url, { waitUntil: "load", timeout: 45_000 });
    await host.waitForTimeout(1500);
    await inject(host);

    const started = await host.evaluate(() => {
      const w = window as any;
      w.__batches = [];
      w.__stats = [];
      const recorder = new w.Tandem.ChangeRecorder(document, {
        onBatch: (b: unknown, s: unknown) => {
          w.__batches.push(b);
          w.__stats.push(s);
        },
      });
      w.__recorder = recorder;
      const t0 = performance.now();
      const snapshot = recorder.start();
      const ms = performance.now() - t0;
      return { snapshot, ms, nodes: document.querySelectorAll("*").length };
    });

    const steps = activitySeconds * 4;
    for (let i = 0; i < steps; i++) {
      await host.mouse.wheel(0, i < steps / 2 ? 600 : -600);
      await host.waitForTimeout(250);
    }
    await host.evaluate(() => window.scrollTo(0, 0));
    await host.waitForTimeout(800);

    const { batches, stats } = await host.evaluate(() => {
      const w = window as any;
      w.__recorder.flush();
      return { batches: w.__batches as Batch[], stats: w.__stats as BatchStats[] };
    });

    const viewer = await context.newPage();
    await viewer.setContent("<!doctype html><html><head></head><body></body></html>");
    await inject(viewer);
    const missing = await viewer.evaluate(
      ({ snapshot, batches }: { snapshot: Snapshot; batches: Batch[] }) => {
        const w = window as any;
        const mirror = new w.Tandem.Mirror(document);
        mirror.applySnapshot(snapshot);
        for (const b of batches) mirror.applyBatch(b);
        return mirror.missing as number;
      },
      { snapshot: started.snapshot, batches },
    );
    await viewer.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
    await viewer.waitForTimeout(1500);

    const [a, b] = await Promise.all([host.screenshot(), viewer.screenshot()]);
    const imgA = PNG.sync.read(a);
    const imgB = PNG.sync.read(b);
    const diff = pixelmatch(imgA.data, imgB.data, null, imgA.width, imgA.height, { threshold: 0.1 });
    const fidelity = 1 - diff / (imgA.width * imgA.height);

    const snapshotJson = JSON.stringify(started.snapshot);
    const opsJson = JSON.stringify(batches);
    const minutes = activitySeconds / 60;
    return {
      url,
      ok: true,
      nodes: started.nodes,
      serializeMs: round(started.ms),
      snapshotKB: kb(snapshotJson.length),
      snapshotGzipKB: kb(gzipSync(snapshotJson).length),
      records: stats.reduce((n, s) => n + s.records, 0),
      ops: stats.reduce((n, s) => n + s.ops, 0),
      batches: batches.length,
      opsKBPerMin: round(kb(opsJson.length) / minutes),
      opsGzipKBPerMin: round(kb(gzipSync(opsJson).length) / minutes),
      missing,
      fidelity: round(fidelity * 100),
    };
  } catch (error) {
    return { url, ok: false, error: String(error).split("\n")[0] };
  } finally {
    await context.close();
  }
}

function kb(bytes: number) {
  return round(bytes / 1024);
}

function round(n: number) {
  return Math.round(n * 10) / 10;
}

function median(values: number[]) {
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const results: Result[] = [];
for (const url of sites) {
  process.stdout.write(`${url} ... `);
  const r = await measure(url);
  results.push(r);
  console.log(r.ok ? `${r.fidelity}% fidelity, ${r.serializeMs} ms snapshot` : `failed: ${r.error}`);
}
await browser.close();

const ok = results.filter((r) => r.ok);
const summary = {
  sites: results.length,
  measured: ok.length,
  medianFidelity: median(ok.map((r) => r.fidelity!)),
  sitesAbove95: ok.filter((r) => r.fidelity! >= 95).length,
  medianSerializeMs: median(ok.map((r) => r.serializeMs!)),
  medianSnapshotGzipKB: median(ok.map((r) => r.snapshotGzipKB!)),
  totalRecords: ok.reduce((n, r) => n + r.records!, 0),
  totalOps: ok.reduce((n, r) => n + r.ops!, 0),
  medianOpsGzipKBPerMin: median(ok.map((r) => r.opsGzipKBPerMin!)),
  totalMissing: ok.reduce((n, r) => n + r.missing!, 0),
};

mkdirSync(here("./results"), { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
writeFileSync(here(`./results/${stamp}.json`), JSON.stringify({ summary, results }, null, 2));

console.log("\nurl | fidelity % | snapshot ms | snapshot gzip KB | records -> ops | ops gzip KB/min");
for (const r of ok) {
  console.log(
    `${r.url} | ${r.fidelity} | ${r.serializeMs} | ${r.snapshotGzipKB} | ${r.records} -> ${r.ops} | ${r.opsGzipKBPerMin}`,
  );
}
console.log("\nsummary", summary);
console.log(`saved results/${stamp}.json`);
