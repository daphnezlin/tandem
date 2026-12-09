# tandem

Use any website together. One person shares a tab, everyone else opens a link and sees it live, and anyone with control can click, type and navigate while the whole group follows.

Work in progress. Share a tab, send the link, and anyone can watch it live in their browser without installing anything. Viewers follow your scrolling until they scroll on their own, and a Follow host button snaps them back. Everyone sees everyone's cursor, and if you tick "Let viewers click and type" in the popup, viewers can click, type, submit forms and open hover menus on your tab.

## Try it

```bash
pnpm install
pnpm dev
```

That runs the signaling server and viewer page locally on port 8787. Then build the extension in another terminal.

```bash
pnpm --filter @tandem/extension build
```

Open `chrome://extensions`, turn on Developer mode, click Load unpacked and pick `apps/extension/.output/chrome-mv3`. Go to any site, click the Tandem icon and hit Share this tab. The popup gives you a link and opens it in a new tab.

To share with people on other computers, deploy the server to Cloudflare and build the extension against it.

```bash
pnpm --filter @tandem/web run deploy
echo "WXT_SERVER_URL=https://tandem.<your-subdomain>.workers.dev" > apps/extension/.env
pnpm --filter @tandem/extension build
```

Some networks (a lot of phone carriers, school and office wifi) block direct connections between browsers. If a viewer can't connect directly within 3 seconds, it starts getting everything through the room's Durable Object over the WebSocket it already has open, and keeps trying the direct connection in the background. If that connects later, it switches over and the host sends a fresh snapshot down the new path. The relay is a bit slower but works anywhere the page loads. Add `?relay` to a viewer link to force the fallback.

If you'd rather use a TURN relay, create a TURN key under Realtime in the Cloudflare dashboard and give the Worker its id and token with `wrangler secret put TURN_KEY_ID` and `wrangler secret put TURN_KEY_API_TOKEN`. The Worker then hands out short-lived TURN credentials to people in a room.

## How the mirror works

- **Snapshot.** Every node gets a numeric id. The page is serialized as a tree with absolute URLs, current form values, and no scripts or inline event handlers. Password and card fields are masked before anything leaves the page.
- **Change stream.** A `MutationObserver` collects changes, and each flush reduces them to their net effect: nodes added and removed in the same flush disappear, repeated attribute and text changes collapse into one op, and moved nodes are removed and re-added.
- **Styles added by JavaScript.** Libraries like emotion and styled-components insert rules with `insertRule`, so the `<style>` tag looks empty in the DOM. The recorder reads those rules from the CSSOM in the snapshot and patches `insertRule`/`deleteRule` to stream later changes.
- **Shadow DOM.** Open shadow roots are serialized with their host and observed like the rest of the page. `attachShadow` is patched so roots attached later get streamed too. Constructed stylesheets in `adoptedStyleSheets` are sent once each and shared by id, so a page with a thousand components using the same sheet only sends it once.
- **Media.** Play state and position of `<video>` and `<audio>` are copied. Viewer media is always muted.
- **Ordering.** New subtrees are emitted in reverse document order, so every insert's `before` sibling already exists on the viewer.
- **Extension.** Nothing runs on a tab until you share it. Sharing injects two scripts. One runs in the page's own world and patches `insertRule`, `attachShadow` and `adoptedStyleSheets`, since content scripts live in an isolated world and can't see the page's calls. It reports to the recorder through DOM events. The recorder runs in the isolated world and streams over a port to the background worker, which relays to every viewer of that tab and re-injects after each navigation.
- **Networking.** The page data goes straight from the host's browser to each viewer over WebRTC data channels. The server is a Cloudflare Worker with one Durable Object per room, and normally it only passes offers and ICE candidates between peers. When a network blocks direct connections, the same Durable Object relays that viewer's frames over WebSockets instead, tagged with the viewer's id so the host can tell them apart. The peer connections live in an offscreen document, since MV3 service workers can't use WebRTC and get killed when idle. Messages are gzipped and split into 64 KB frames. The host keeps the latest snapshot plus every batch since, so someone joining late gets caught up without re-snapshotting the page for everyone, and a viewer that falls behind gets a fresh catch-up instead of an ever-growing buffer.
- **Latency.** Each batch carries the time of its first DOM change. Viewers estimate the clock offset to the host with pings over the data channel and measure until the change is painted, so the number works across two machines. The viewer shows the p50 in its header.
- **Isolation.** The mirror lives in an iframe whose Content Security Policy is `script-src 'none'` with no frames, objects, workers or form targets, set before the snapshot goes in, so nothing from the site can run on the viewer's side even if something slipped past the serializer. I first used a sandbox with scripts turned off, but Safari then also refuses to run the viewer's own event listeners on that frame, so taps and clicks from iPhones did nothing. There's a test that injects a script, an inline handler, a `javascript:` link and an iframe into the mirror and checks none of them run or load.
- **Shared control.** Viewers send what they did in terms of mirror node ids plus where inside the element they were, not screen coordinates, so a click lands on the same element even if fonts make the layouts slightly different. The host replays it with the full event sequence (pointerdown, mousedown, focus, pointerup, mouseup, click) so default actions like following links and toggling checkboxes still happen. Typing goes through the native value setter and an input event, which is what React and friends listen for, and Enter submits the form. Password fields can't be typed into remotely. Control is off by default and the host enforces it, so a viewer can't just send control messages anyway. The field a viewer is typing in ignores echoes from the host so their caret doesn't jump.
- **Cursors.** Cursors are anchored the same way, to a node id and a spot inside it. On the host page they're drawn in a `<tandem-overlay>` element that the recorder skips, so they never get mirrored back. Phones don't have a pointer between taps, so touch viewers don't get a cursor. Each tap shows up for everyone as a ring with their name that fades out.
- **Follow mode.** The host's scroll position is sent as an element plus how far its top is from the top of the screen, not as a pixel offset, so viewers land on the same content even if their fonts make the page a bit taller. Fixed and sticky headers are skipped when picking that element since they don't move. Wheel, touch or keyboard scrolling on the viewer turns following off.
- **Names.** Each viewer tab keeps a random client id in session storage and sends it when it joins, so reconnecting or reloading keeps the same guest name and color instead of showing up as a new person.
- **Mirror.** The viewer applies the snapshot and then each batch in order. A skipped batch is detected by its sequence number so the viewer can ask for a fresh snapshot.

## Tests

```bash
pnpm install
pnpm --filter @tandem/mirror exec playwright install chromium
pnpm test
```

The extension has an end to end test that builds it, starts the real Worker with Wrangler, loads the extension into Chromium, shares a local page and watches it over WebRTC. It checks follow mode, names surviving a reload, shared control (clicks, typing, Enter, hover menus, the password rule, turning control off) and cursors in both directions, plus DOM changes, injected CSS, shadow roots, form input, navigation, the back button, late joiners and stopping, measures latency with the viewer in a separate browser, blocks WebRTC in one viewer to check it falls back to the relay, and slows WebRTC down in another to check it switches from the relay to direct.

Tests run in real Chromium (Vitest browser mode). The property test generates random batches of DOM mutations (inserts, removals, moves between parents, attribute and text changes, script nodes, shadow roots attached mid-batch) and checks that the mirror matches the host exactly after every flush.

## Benchmark

```bash
pnpm bench
pnpm bench --sites my-sites.txt --seconds 20 --runs 5
```

Each site is measured three times by default and the median run is reported, since ads and live content make single runs noisy. For every site in `bench/sites.txt` it loads the page, starts recording, scrolls for a while, rebuilds the page in a second tab from the snapshot and the recorded batches, and compares screenshots. Media is paused and animations are frozen on both sides before the screenshots so timing doesn't count as a difference. The viewer loads fonts through a proxy that adds CORS headers (turn it off with `--no-proxy`), which stands in for the asset proxy the extension will have, since fonts and some images refuse to load from another origin. It reports visual fidelity, snapshot time and size, mutation records vs emitted ops, and bandwidth per minute. Results go to `bench/results/`.

Every bug the property test found is kept as a fixed case in `test/regressions.test.ts`.

## Layout

```
packages/mirror   serializer, change recorder, mirror
packages/wire     wire format (gzip and framing for data channels)
apps/extension    Chrome extension (WXT)
apps/web          signaling server (Cloudflare Worker) and viewer page
bench             real-site benchmark
```
