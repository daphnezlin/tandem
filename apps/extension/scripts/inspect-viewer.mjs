import { devices, webkit } from "playwright";

const link = process.argv[2];
if (!link) {
  console.error("usage: pnpm --filter @tandem/extension inspect <share link>");
  process.exit(1);
}

const browser = await webkit.launch();
const context = await browser.newContext({ ...devices["iPhone 15"] });
const page = await context.newPage();
page.on("console", (message) => console.log(`[console ${message.type()}] ${message.text()}`));
await page.goto(link);
const frame = await (await page.waitForSelector("#frame", { state: "attached" })).contentFrame();
await frame.waitForSelector("body *", { timeout: 20_000 });
await page.waitForTimeout(6000);

console.log("status:", await page.locator("#status").textContent());
const videos = await frame.evaluate(() =>
  [...document.querySelectorAll("video")].map((video) => {
    const box = video.getBoundingClientRect();
    const hiddenBy = [];
    for (let el = video; el; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
        hiddenBy.push(`${el.tagName.toLowerCase()}.${String(el.className).split(" ").join(".")} display=${style.display} visibility=${style.visibility} opacity=${style.opacity}`);
      }
    }
    return {
      src: video.currentSrc || video.getAttribute("src"),
      sources: [...video.querySelectorAll("source")].map((source) => `${source.src} ${source.type} ${source.media}`),
      poster: video.poster,
      readyState: video.readyState,
      networkState: video.networkState,
      error: video.error?.code ?? null,
      paused: video.paused,
      muted: video.muted,
      playsInline: video.playsInline,
      box: `${Math.round(box.width)}x${Math.round(box.height)} at ${Math.round(box.left)},${Math.round(box.top)}`,
      hiddenBy,
    };
  }),
);
console.log(JSON.stringify(videos, null, 2));
await page.screenshot({ path: "viewer-iphone.png" });
console.log("screenshot saved to apps/extension/viewer-iphone.png");
await browser.close();
