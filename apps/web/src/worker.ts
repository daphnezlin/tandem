import { Room, type Env as RoomEnv } from "./room.ts";

export { Room };

interface Env extends RoomEnv {
  ROOMS: DurableObjectNamespace<Room>;
  ASSETS: Fetcher;
}

const ROOM_ID = /^[A-Za-z0-9_-]{16,64}$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/api\/rooms\/([^/]+)\/ws$/);
    if (match && ROOM_ID.test(match[1]!)) {
      return env.ROOMS.get(env.ROOMS.idFromName(match[1]!)).fetch(request);
    }
    if (url.pathname.startsWith("/api/")) return new Response("Not found", { status: 404 });
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
