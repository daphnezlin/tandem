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
const headed = args.includes("--headed");
const proxy = !args.includes("--no-proxy");
const canvas = !args.includes("--no-canvas");
const runs = Number(flag("runs", "3"));
const viewport = { width: 1280, height: 800 };
const VIEWER_URL = "https://viewer.tandem.test/";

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
  blocked?: boolean;
  records?: number;
  changes?: number;
  ops?: number;
  features?: Features;
  fontsHost?: number;
  fontsViewer?: number;
  batches?: number;
  opsKBPerMin?: number;
  opsGzipKBPerMin?: number;
  missing?: number;
  canvasesStreamed?: number;
  brokenStyles?: string[];
  fidelity?: number;
  fidelityRange?: [number, number];
}

interface Features {
  canvas: number;
  iframes: number;
  video: number;
  shadowRoots: number;
  scriptStyles: number;
}

const browser = await chromium.launch({
  headless: !headed,
  executablePath: process.env.CHROME_PATH || undefined,
});
const probe = await browser.newPage();
const userAgent = (await probe.evaluate(() => navigator.userAgent)).replace("HeadlessChrome", "Chrome");
await probe.close();

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = here(`./results/${stamp}`);
mkdirSync(outDir, { recursive: true });

async function inject(page: Page) {
  await page.addScriptTag({ content: `globalThis.__name ??= (f) => f;\n${library}` });
}

async function measure(url: string): Promise<Result> {
  const context = await browser.newContext({ viewport, bypassCSP: true, userAgent });
  try {
    const host = await context.newPage();
    await host.goto(url, { waitUntil: "load", timeout: 45_000 });
    await host.waitForTimeout(1500);
    await inject(host);

    const started = await host.evaluate((canvas: boolean) => {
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
      if (canvas) {
        w.__frames = new Map();
        const capture = new w.Tandem.CanvasCapture(window, (el: Element, message: { kind: string; key?: boolean }) => {
          const id = recorder.registry.get(el);
          if (id === undefined) return;
          if (message.kind !== "frame" || message.key || !w.__frames.has(id)) w.__frames.set(id, []);
          w.__frames.get(id).push(message);
        });
        capture.install();
        capture.start();
        w.__capture = capture;
      }
      return { snapshot, ms, nodes: document.querySelectorAll("*").length };
    }, canvas);

    const steps = activitySeconds * 4;
    for (let i = 0; i < steps; i++) {
      await host.mouse.wheel(0, i < steps / 2 ? 600 : -600);
      await host.waitForTimeout(250);
    }
    await host.evaluate(() => {
      window.scrollTo(0, 0);
      document.querySelectorAll("video, audio").forEach((m) => (m as HTMLMediaElement).pause());
    });
    await host.waitForTimeout(800);

    const features = await host.evaluate(() => {
      const all = Array.from(document.querySelectorAll("*"));
      const scriptStyles =
        Array.from(document.querySelectorAll("style")).filter(
          (s) => !s.textContent?.trim() && (s.sheet?.cssRules.length ?? 0) > 0,
        ).length + document.adoptedStyleSheets.length;
      return {
        canvas: document.querySelectorAll("canvas").length,
        iframes: document.querySelectorAll("iframe").length,
        video: document.querySelectorAll("video").length,
        shadowRoots: all.filter((el) => el.shadowRoot).length,
        scriptStyles,
      };
    });
    const loadedFonts = () => Array.from(document.fonts).filter((f) => f.status === "loaded").length;
    const fontsHost = await host.evaluate(loadedFonts);

    const { batches, stats } = await host.evaluate(() => {
      const w = window as any;
      w.__recorder.flush();
      return { batches: w.__batches as Batch[], stats: w.__stats as BatchStats[] };
    });

    const viewer = await context.newPage();
    if (proxy) {
      await viewer.route("**/*", async (route) => {
        const request = route.request();
        const type = request.resourceType();
        const corsImage = type === "image" && (await request.allHeaders())["sec-fetch-mode"] === "cors";
        if (type !== "font" && !corsImage) return route.continue();
        try {
          const response = await context.request.fetch(request, { maxRedirects: 5, timeout: 15_000 });
          const headers: Record<string, string> = { ...response.headers(), "access-control-allow-origin": "*" };
          for (const name of ["content-encoding", "content-length", "transfer-encoding", "content-security-policy", "x-frame-options"]) {
            delete headers[name];
          }
          await route.fulfill({ status: response.status(), headers, body: await response.body() });
        } catch {
          await route.abort().catch(() => {});
        }
      });
    }
    await viewer.route(`${VIEWER_URL}**`, (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><html><head></head><body></body></html>" }),
    );
    const brokenStyles: string[] = [];
    viewer.on("requestfailed", (request) => {
      if (request.resourceType() === "stylesheet") brokenStyles.push(`${request.url().slice(0, 80)} (${request.failure()?.errorText})`);
    });
    viewer.on("response", (response) => {
      if (response.request().resourceType() === "stylesheet" && response.status() >= 400) {
        brokenStyles.push(`${response.url().slice(0, 80)} (status ${response.status()})`);
      }
    });
    await viewer.goto(VIEWER_URL);
    await inject(viewer);
    const missing = await viewer.evaluate(
      ({ snapshot, batches }: { snapshot: Snapshot; batches: Batch[] }) => {
        const w = window as any;
        const mirror = new w.Tandem.Mirror(document);
        w.__mirror = mirror;
        mirror.applySnapshot(snapshot);
        for (const b of batches) mirror.applyBatch(b);
        return mirror.missing as number;
      },
      { snapshot: started.snapshot, batches },
    );
    await viewer.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
    await viewer.evaluate(() =>
      Promise.all(
        Array.from(document.querySelectorAll("video")).map((v) =>
          v.readyState >= 2 && !v.seeking
            ? null
            : new Promise((r) => {
                v.addEventListener("seeked", r, { once: true });
                v.addEventListener("loadeddata", r, { once: true });
                setTimeout(r, 3000);
              }),
        ),
      ),
    );
    let canvasesStreamed = 0;
    if (canvas) {
      const frames = await host.evaluate(async () => {
        const w = window as any;
        w.__capture.requestKey();
        await new Promise((done) => setTimeout(done, 800));
        w.__capture.stop();
        return [...w.__frames.entries()];
      });
      canvasesStreamed = await viewer.evaluate(async (frames: [number, unknown[]][]) => {
        const w = window as any;
        const player = new w.Tandem.CanvasPlayer(() => {});
        for (const [id, messages] of frames) {
          const target = () => {
            const node = w.__mirror.nodeOf(id);
            return node?.tagName === "CANVAS" || node?.tagName === "VIDEO" ? node : null;
          };
          for (const message of messages) player.play(String(id), message, target);
        }
        await new Promise((done) => setTimeout(done, 500));
        return frames.length;
      }, frames);
    }
    await viewer.waitForTimeout(1500);
    const freeze = "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}";
    await Promise.all([host.addStyleTag({ content: freeze }), viewer.addStyleTag({ content: freeze })]);
    await host.waitForTimeout(300);

    const fontsViewer = await viewer.evaluate(loadedFonts);
    const [a, b] = await Promise.all([host.screenshot(), viewer.screenshot()]);
    const imgA = PNG.sync.read(a);
    const imgB = PNG.sync.read(b);
    const out = new PNG({ width: imgA.width, height: imgA.height });
    const diff = pixelmatch(imgA.data, imgB.data, out.data, imgA.width, imgA.height, { threshold: 0.1 });
    const fidelity = 1 - diff / (imgA.width * imgA.height);
    const blocked = started.nodes < 150;
    if (fidelity < 0.95 && !blocked) {
      const slug = new URL(url).hostname.replace(/^www\./, "");
      writeFileSync(`${outDir}/${slug}-host.png`, a);
      writeFileSync(`${outDir}/${slug}-viewer.png`, b);
      writeFileSync(`${outDir}/${slug}-diff.png`, PNG.sync.write(out));
    }

    const snapshotJson = JSON.stringify(started.snapshot);
    const opsJson = JSON.stringify(batches);
    const minutes = activitySeconds / 60;
    return {
      url,
      ok: true,
      nodes: started.nodes,
      blocked,
      features,
      fontsHost,
      fontsViewer,
      serializeMs: round(started.ms),
      snapshotKB: kb(snapshotJson.length),
      snapshotGzipKB: kb(gzipSync(snapshotJson).length),
      records: stats.reduce((n, s) => n + s.records, 0),
      changes: stats.reduce((n, s) => n + s.changes, 0),
      ops: stats.reduce((n, s) => n + s.ops, 0),
      batches: batches.length,
      opsKBPerMin: round(kb(opsJson.length) / minutes),
      opsGzipKBPerMin: round(kb(gzipSync(opsJson).length) / minutes),
      missing,
      canvasesStreamed,
      brokenStyles,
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

async function measureMedian(url: string): Promise<Result> {
  const attempts: Result[] = [];
  for (let i = 0; i < runs; i++) attempts.push(await measure(url));
  const good = attempts.filter((r) => r.ok && !r.blocked).sort((a, b) => a.fidelity! - b.fidelity!);
  if (good.length === 0) return attempts[attempts.length - 1]!;
  const mid = good[Math.floor(good.length / 2)]!;
  return { ...mid, fidelityRange: [good[0]!.fidelity!, good[good.length - 1]!.fidelity!] };
}

const results: Result[] = [];
for (const url of sites) {
  process.stdout.write(`${url} ... `);
  const r = await measureMedian(url);
  results.push(r);
  if (!r.ok) console.log(`failed: ${r.error}`);
  else if (r.blocked) console.log(`blocked (only ${r.nodes} elements, probably a bot check)`);
  else {
    console.log(`${r.fidelity}% fidelity (range ${r.fidelityRange![0]} to ${r.fidelityRange![1]}), ${r.serializeMs} ms snapshot`);
    for (const style of r.brokenStyles ?? []) console.log(`  stylesheet didn't load in the viewer: ${style}`);
  }
}
await browser.close();

const ok = results.filter((r) => r.ok && !r.blocked);
const summary = {
  sites: results.length,
  measured: ok.length,
  blocked: results.filter((r) => r.blocked).length,
  failed: results.filter((r) => !r.ok).length,
  runsPerSite: runs,
  meanFidelity: round(ok.reduce((n, r) => n + r.fidelity!, 0) / ok.length),
  medianFidelity: median(ok.map((r) => r.fidelity!)),
  sitesAbove95: ok.filter((r) => r.fidelity! >= 95).length,
  medianSerializeMs: median(ok.map((r) => r.serializeMs!)),
  medianSnapshotGzipKB: median(ok.map((r) => r.snapshotGzipKB!)),
  totalChanges: ok.reduce((n, r) => n + r.changes!, 0),
  totalOps: ok.reduce((n, r) => n + r.ops!, 0),
  medianOpsGzipKBPerMin: median(ok.map((r) => r.opsGzipKBPerMin!)),
  totalMissing: ok.reduce((n, r) => n + r.missing!, 0),
};

writeFileSync(`${outDir}/results.json`, JSON.stringify({ summary, results }, null, 2));

console.log("\nurl | fidelity % | snapshot ms | gzip KB | changes -> ops | KB/min | fonts host/viewer | canvas iframe video shadow jsStyles");
for (const r of ok) {
  const f = r.features!;
  console.log(
    `${r.url} | ${r.fidelity} | ${r.serializeMs} | ${r.snapshotGzipKB} | ${r.changes} -> ${r.ops} | ${r.opsGzipKBPerMin} | ${r.fontsHost}/${r.fontsViewer} | ${f.canvas} ${f.iframes} ${f.video} ${f.shadowRoots} ${f.scriptStyles}`,
  );
}
console.log(`\nasset proxy: ${proxy ? "on for fonts and CORS images, like the extension's" : "off"}`);
console.log(`canvas streaming: ${canvas ? "on" : "off"}`);
console.log("summary", summary);
console.log(`saved results/${stamp}/ (screenshots for sites under 95%)`);
