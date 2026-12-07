import type { Request } from "../../src/messages.ts";

const status = document.querySelector<HTMLParagraphElement>("#status")!;
const button = document.querySelector<HTMLButtonElement>("#toggle")!;

const ask = <T>(request: Request) => browser.runtime.sendMessage(request) as Promise<T>;

const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
const tabId = tab?.id;

const render = (shared: boolean) => {
  status.textContent = shared ? "This tab is being shared" : "Not sharing";
  button.textContent = shared ? "Stop sharing" : "Share this tab";
  button.classList.toggle("stop", shared);
  button.disabled = false;
};

if (tabId === undefined || !tab?.url?.startsWith("http")) {
  status.textContent = "Tandem can only share regular web pages";
} else {
  let shared = await ask<boolean>({ type: "status", tabId });
  render(shared);
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      await ask({ type: shared ? "stop" : "share", tabId });
      shared = !shared;
      render(shared);
    } catch (error) {
      status.textContent = `Could not share this tab. ${(error as Error).message}`;
      button.disabled = false;
    }
  });
}
