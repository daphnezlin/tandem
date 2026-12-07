import type { FromViewer, HostMessage, Request, ToHost, ToViewer } from "../src/messages.ts";

type Port = Browser.runtime.Port;

export default defineBackground(() => {
  const hosts = new Map<number, Port>();
  const viewers = new Map<number, Set<Port>>();

  const sharedTabs = async (): Promise<number[]> => {
    const { shared } = await browser.storage.session.get("shared");
    return (shared as number[] | undefined) ?? [];
  };

  const setShared = async (tabId: number, on: boolean) => {
    const tabs = new Set(await sharedTabs());
    if (on) tabs.add(tabId);
    else tabs.delete(tabId);
    await browser.storage.session.set({ shared: [...tabs] });
  };

  const toViewers = (tabId: number, message: ToViewer) => {
    for (const port of viewers.get(tabId) ?? []) port.postMessage(message);
  };

  const toHost = (tabId: number, message: ToHost) => hosts.get(tabId)?.postMessage(message);

  const inject = async (tabId: number) => {
    await browser.scripting.executeScript({ target: { tabId }, files: ["/hooks.js"], world: "MAIN", injectImmediately: true });
    await browser.scripting.executeScript({ target: { tabId }, files: ["/recorder.js"], injectImmediately: true });
  };

  const share = async (tabId: number) => {
    const tab = await browser.tabs.get(tabId);
    await setShared(tabId, true);
    await inject(tabId);
    await browser.tabs.create({ url: browser.runtime.getURL(`/viewer.html?tab=${tabId}`), index: tab.index + 1 });
  };

  const stop = async (tabId: number) => {
    await setShared(tabId, false);
    toHost(tabId, { type: "stop" });
    hosts.delete(tabId);
    toViewers(tabId, { type: "ended" });
  };

  browser.runtime.onMessage.addListener((request: Request) => {
    if (request.type === "share") return share(request.tabId).then(() => true);
    if (request.type === "stop") return stop(request.tabId).then(() => true);
    if (request.type === "status") return sharedTabs().then((tabs) => tabs.includes(request.tabId));
  });

  browser.runtime.onConnect.addListener((port) => {
    if (port.name === "host") {
      const tabId = port.sender?.tab?.id;
      if (tabId === undefined) return;
      hosts.set(tabId, port);
      port.onMessage.addListener((message: HostMessage) => toViewers(tabId, message));
      port.onDisconnect.addListener(() => {
        void browser.runtime.lastError;
        if (hosts.get(tabId) === port) hosts.delete(tabId);
      });
      sharedTabs().then((tabs) => {
        if (tabs.includes(tabId)) return;
        hosts.delete(tabId);
        port.postMessage({ type: "stop" } satisfies ToHost);
      });
      return;
    }

    if (port.name.startsWith("viewer:")) {
      const tabId = Number(port.name.slice("viewer:".length));
      const set = viewers.get(tabId) ?? new Set<Port>();
      viewers.set(tabId, set);
      set.add(port);
      port.onMessage.addListener((message: FromViewer) => {
        if (message.type === "resync") toHost(tabId, { type: "resync" });
      });
      port.onDisconnect.addListener(() => {
        void browser.runtime.lastError;
        set.delete(port);
      });
      sharedTabs().then((tabs) => {
        if (!tabs.includes(tabId)) port.postMessage({ type: "ended" } satisfies ToViewer);
        else if (hosts.has(tabId)) toHost(tabId, { type: "resync" });
        else port.postMessage({ type: "waiting" } satisfies ToViewer);
      });
    }
  });

  browser.webNavigation.onDOMContentLoaded.addListener(async ({ tabId, frameId }) => {
    if (frameId !== 0 || !(await sharedTabs()).includes(tabId)) return;
    await inject(tabId).catch(() => toViewers(tabId, { type: "waiting" }));
  });

  browser.tabs.onRemoved.addListener(async (tabId) => {
    if ((await sharedTabs()).includes(tabId)) await stop(tabId);
  });
});
