import { execSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { chromium, type BrowserContext, type Frame, type Page } from "playwright";
import type { WxtBrowser } from "wxt/browser";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const pages: Record<string, string> = {
  "/a": `<!doctype html><html><head><style id="s"></style></head><body><h1>Page A</h1><ul id="list"><li>one</li></ul><div id="host"></div><a id="next" href="/b">next</a></body></html>`,
  "/b": `<!doctype html><html><body><h1>Page B</h1><input id="name"></body></html>`,
};

declare const chrome: WxtBrowser;

let server: Server;
let origin: string;
let context: BrowserContext;
let extensionId: string;

beforeAll(async () => {
  const root = resolve(import.meta.dirname, "..");
  execSync("pnpm exec wxt build", { cwd: root, stdio: "ignore" });
  server = createServer((req, res) => {
    const body = pages[req.url ?? ""];
    res.writeHead(body ? 200 : 404, { "content-type": "text/html" });
    res.end(body ?? "");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  const extension = resolve(root, ".output/chrome-mv3");
  context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    executablePath: process.env.CHROME_PATH,
    headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  extensionId = new URL(worker.url()).host;
});

afterAll(async () => {
  await context?.close();
  server?.close();
});

async function share(host: Page): Promise<Frame> {
  const control = await context.newPage();
  await control.goto(`chrome-extension://${extensionId}/popup.html`);
  const viewerOpened = context.waitForEvent("page", (page) => page.url().includes("viewer.html"));
  await control.evaluate(async (url) => {
    const [tab] = await chrome.tabs.query({ url });
    await chrome.runtime.sendMessage({ type: "share", tabId: tab!.id });
  }, host.url());
  const viewer = await viewerOpened;
  await control.close();
  await viewer.waitForLoadState();
  const frame = viewer.frames().find((f) => f !== viewer.mainFrame());
  if (!frame) throw new Error("viewer has no frame");
  return frame;
}

describe("sharing a tab", () => {
  it("mirrors the page live and follows navigation", async () => {
    const host = await context.newPage();
    await host.goto(`${origin}/a`);
    const mirror = await share(host);

    await expect.poll(() => mirror.locator("h1").textContent()).toBe("Page A");

    await host.evaluate(() => {
      const li = document.createElement("li");
      li.textContent = "two";
      document.getElementById("list")!.append(li);
      (document.getElementById("s") as HTMLStyleElement).sheet!.insertRule("h1 { color: rgb(255, 0, 0); }");
      const root = document.getElementById("host")!.attachShadow({ mode: "open" });
      root.innerHTML = "<p>from shadow</p>";
    });
    await expect.poll(() => mirror.locator("#list li").count()).toBe(2);
    await expect.poll(() => mirror.locator("h1").evaluate((el) => getComputedStyle(el).color)).toBe("rgb(255, 0, 0)");
    await expect.poll(() => mirror.locator("#host p").textContent()).toBe("from shadow");

    await host.click("#next");
    await host.waitForURL(`${origin}/b`);
    await expect.poll(() => mirror.locator("h1").textContent()).toBe("Page B");

    await host.fill("#name", "daphne");
    await expect.poll(() => mirror.locator("#name").inputValue()).toBe("daphne");

    await host.goBack();
    await expect.poll(() => mirror.locator("h1").textContent()).toBe("Page A");
  });

  it("does not let viewer clicks navigate the mirror", async () => {
    const host = await context.newPage();
    await host.goto(`${origin}/a`);
    const mirror = await share(host);
    await expect.poll(() => mirror.locator("h1").textContent()).toBe("Page A");
    await mirror.locator("#next").click();
    await new Promise((done) => setTimeout(done, 300));
    expect(await mirror.locator("h1").textContent()).toBe("Page A");
  });
});
