import type { Request, Share } from "../../src/messages.ts";

const status = document.querySelector<HTMLParagraphElement>("#status")!;
const button = document.querySelector<HTMLButtonElement>("#toggle")!;
const linkRow = document.querySelector<HTMLDivElement>("#link")!;
const url = document.querySelector<HTMLInputElement>("#url")!;
const copy = document.querySelector<HTMLButtonElement>("#copy")!;
const controlRow = document.querySelector<HTMLLabelElement>("#control-row")!;
const control = document.querySelector<HTMLInputElement>("#control")!;

const ask = <T>(request: Request) => browser.runtime.sendMessage(request) as Promise<T>;

const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
const tabId = tab?.id;

const render = (share: Share | null) => {
  status.textContent = share ? "Anyone with this link can watch" : "Not sharing";
  button.textContent = share ? "Stop sharing" : "Share this tab";
  button.classList.toggle("stop", Boolean(share));
  button.disabled = false;
  linkRow.hidden = !share;
  controlRow.hidden = !share;
  control.checked = share?.control ?? false;
  url.value = share?.link ?? "";
};

copy.addEventListener("click", async () => {
  await navigator.clipboard.writeText(url.value);
  copy.textContent = "Copied";
  setTimeout(() => (copy.textContent = "Copy link"), 1500);
});

if (tabId === undefined || !tab?.url?.startsWith("http")) {
  status.textContent = "Tandem can only share regular web pages";
} else {
  let share = await ask<Share | null>({ type: "status", tabId });
  render(share);
  control.addEventListener("change", async () => {
    share = await ask<Share | null>({ type: "control", tabId, allowed: control.checked });
    render(share);
  });
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      share = share ? (await ask({ type: "stop", tabId }), null) : await ask<Share>({ type: "share", tabId });
      render(share);
    } catch (error) {
      status.textContent = `Could not share this tab. ${(error as Error).message}`;
      button.disabled = false;
    }
  });
}
