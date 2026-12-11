const cache = new Map();

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

async function viewerPage() {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return windows.find((client) => new URL(client.url).pathname.startsWith("/r/"));
}

function askHost(client, url) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = ({ data }) => resolve(data);
    client.postMessage({ type: "asset", url }, [channel.port2]);
    setTimeout(() => resolve(null), 10000);
  });
}

async function fromHost(request) {
  let found = cache.get(request.url);
  if (!found) {
    const client = await viewerPage();
    found = client ? await askHost(client, request.url) : null;
    if (!found) return fetch(request);
    cache.set(request.url, found);
  }
  return new Response(found.bytes, { headers: { "content-type": found.mime } });
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const corsImage = request.destination === "image" && request.mode === "cors";
  if (request.destination !== "font" && !corsImage) return;
  if (new URL(request.url).origin === self.location.origin) return;
  event.respondWith(fromHost(request));
});
