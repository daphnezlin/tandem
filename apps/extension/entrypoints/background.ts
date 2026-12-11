import { SERVER_URL } from "../src/config.ts";
import type { OffscreenRequest, Request, Share } from "../src/messages.ts";

const randomId = (bytes: number) => {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export default defineBackground(() => {
  const shares = async (): Promise<Record<number, Share>> => {
    const { shares } = await browser.storage.session.get("shares");
    return (shares as Record<number, Share> | undefined) ?? {};
  };

  const saveShares = (all: Record<number, Share>) => browser.storage.session.set({ shares: all });

  let creating: Promise<void> | null = null;

  const ensureOffscreen = async () => {
    const existing = await browser.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
    if (existing.length) return;
    creating ??= browser.offscreen
      .createDocument({
        url: "offscreen.html",
        reasons: ["WEB_RTC"],
        justification: "Keeps peer connections to viewers open while a tab is shared",
      })
      .finally(() => {
        creating = null;
      });
    await creating;
  };

  const toOffscreen = (request: OffscreenRequest) => browser.runtime.sendMessage(request);

  const inject = async (tabId: number, frameId?: number) => {
    const target = frameId === undefined ? { tabId, allFrames: true } : { tabId, frameIds: [frameId] };
    await browser.scripting.executeScript({ target, files: ["/hooks.js"], world: "MAIN", injectImmediately: true });
    await browser.scripting.executeScript({ target, files: ["/recorder.js"], injectImmediately: true });
  };

  const share = async (tabId: number): Promise<Share> => {
    const all = await shares();
    const existing = all[tabId];
    if (existing) return existing;
    const tab = await browser.tabs.get(tabId);
    const room = randomId(16);
    const created: Share = { tabId, room, token: randomId(32), link: `${SERVER_URL}/r/${room}`, control: false };
    await ensureOffscreen();
    await toOffscreen({ target: "offscreen", type: "start", share: created });
    await saveShares({ ...all, [tabId]: created });
    await inject(tabId);
    await browser.tabs.create({ url: created.link, index: tab.index + 1, active: false });
    return created;
  };

  const stop = async (tabId: number) => {
    const all = await shares();
    if (!all[tabId]) return;
    delete all[tabId];
    await saveShares(all);
    await toOffscreen({ target: "offscreen", type: "stop", tabId }).catch(() => {});
  };

  const setControl = async (tabId: number, allowed: boolean) => {
    const all = await shares();
    const share = all[tabId];
    if (!share) return null;
    const updated = { ...share, control: allowed };
    await saveShares({ ...all, [tabId]: updated });
    await toOffscreen({ target: "offscreen", type: "control", tabId, allowed });
    return updated;
  };

  browser.runtime.onMessage.addListener((request: Request & { target?: string }) => {
    if (request.target) return;
    if (request.type === "share") return share(request.tabId);
    if (request.type === "stop") return stop(request.tabId).then(() => null);
    if (request.type === "status") return shares().then((all) => all[request.tabId] ?? null);
    if (request.type === "control") return setControl(request.tabId, request.allowed);
  });

  browser.webNavigation.onDOMContentLoaded.addListener(async ({ tabId, frameId }) => {
    if (!(await shares())[tabId]) return;
    await inject(tabId, frameId).catch(() => {});
  });

  browser.tabs.onRemoved.addListener((tabId) => {
    void stop(tabId);
  });
});
