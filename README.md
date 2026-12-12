# tandem

[![CI](https://github.com/daphnezlin/tandem/actions/workflows/ci.yml/badge.svg)](https://github.com/daphnezlin/tandem/actions/workflows/ci.yml)

Browse any website together. One person shares a tab, everyone else opens a link and sees it live, and if the host allows it they can click, type and navigate while the whole group follows along.

No installs for viewers, no screen sharing, no site integration. It works on sites that have never heard of it.

![Sharing Amazon from a laptop to a phone](docs/demo.gif)

[Two minute walkthrough](VIDEO_LINK)

## What it does

- **Share a tab, send a link.** The host has the Chrome extension. Viewers just open the link in any browser, including phones.
- **Live, not a video.** Viewers get the actual page (real text, real layout, crisp at any zoom), rebuilt from the host's DOM as it changes. Canvases, like Figma's editor or charts, are the one exception and get streamed as video.
- **Shared control.** Tick "Let viewers click and type" and viewers can click links, fill in forms, search and open hover menus on the host's tab. Off by default, and password fields are always off limits.
- **Cursors and taps.** Everyone sees everyone's cursor with a name. Taps from phones show up as a ring.
- **Follow mode.** Viewers scroll with the host, including inside scrollable panels, until they scroll on their own, and one button snaps them back.
- **Works on bad networks.** Direct peer to peer when possible, relayed through Cloudflare when a network blocks that, and it switches back to direct if it can.

## Numbers

| | |
|---|---|
| Visual fidelity on 17 real sites (Amazon, Reddit, GitHub, YouTube, Stripe, Figma...) | 98.5% mean, 99.9% median, 15 of 17 at 95% or above |
| Ops sent vs raw DOM mutations | about 53% fewer |
| Snapshot time, median site | about 10 ms |
| Time to first view after opening a link | about 150 ms on one machine, including when direct connections are blocked |
| First view of a 4,000 post page | about 200 ms vs about 490 ms without splitting the snapshot |
| End to end latency, DOM change on the host to paint on the viewer | 2 to 4 ms p50 direct on one machine, 86 ms p50 relayed from a laptop to a phone |
| Property test | random mutation batches, 15,000 cases in a stress run, 3 real bugs found |

Fidelity is pixel by pixel screenshot comparison of the real page against the mirror, median of three runs per site (see [Benchmark](#benchmark)). Latency is measured in the viewer with clock offset correction, so it works across two machines.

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

To share with people on other computers, deploy the server to Cloudflare (the free plan is enough) and build the extension against it.

```bash
pnpm --filter @tandem/web run deploy
echo "WXT_SERVER_URL=https://tandem.<your-subdomain>.workers.dev" > apps/extension/.env
pnpm --filter @tandem/extension build
```

## How it works

```
 host's Chrome                                         viewer's browser
┌──────────────────────────────┐                     ┌───────────────────────┐
│ shared tab                   │                     │ viewer page           │
│  hooks (page world)          │    WebRTC data      │  mirror in a locked   │
│  recorder (isolated world) ──┼──► offscreen doc ◄──┼─► down iframe         │
│  controller, cursor overlay  │    channel, or      │  cursors, follow,     │
└──────────────────────────────┘    relay fallback   │  input capture        │
                                         ▲           └───────────────────────┘
                                         │ signaling
                              Cloudflare Worker + one Durable Object per room
```

### Recording the page

- **Snapshot.** Every node gets a numeric id. The page is serialized as a tree with absolute URLs, current form values, and no scripts or inline event handlers. Password and card fields are masked before anything leaves the page.
- **Window size.** The host's viewport is sent with the snapshot and again whenever the window is resized, so viewers switch to the same responsive layout (narrow the window and they get the mobile menu too).
- **Background tabs.** Changes are normally flushed once per animation frame. Chrome throttles timers in background tabs down to about once a minute, so when the shared tab is hidden the recorder flushes through a `MessageChannel` instead, which isn't throttled, and anything waiting for a frame is sent the moment the tab gets hidden. Otherwise switching away from the shared tab made viewers lag by up to a minute.
- **On screen first.** Long pages make big snapshots (Reddit is about 250 KB compressed), and viewers can't see anything until it all arrives. So the snapshot is split. Anything more than a screen above or two screens below what the host can see keeps its element but leaves out its children, which go in a second message sent right after. Viewers draw the first part as soon as it lands, wait for that frame to actually paint, and then fill in the rest (anything that arrives meanwhile queues behind it so order is kept). A property test applies thousands of random mutation batches on top of split snapshots and checks the result always matches the host. Both parts are compressed once when the page changes, and every viewer who joins gets those same bytes.
- **Change stream.** A `MutationObserver` collects changes, and each flush reduces them to their net effect. Nodes added and removed in the same flush disappear, repeated attribute and text changes collapse into one op, and moved nodes are removed and re-added. New subtrees go out in reverse document order so every insert's `before` sibling already exists on the viewer.
- **Styles added by JavaScript.** Libraries like emotion and styled-components insert rules with `insertRule`, so the `<style>` tag looks empty in the DOM. The recorder reads those rules from the CSSOM in the snapshot and streams later `insertRule` and `deleteRule` calls.
- **Shadow DOM.** Open shadow roots are serialized with their host and observed like the rest of the page, including roots attached later. Constructed stylesheets in `adoptedStyleSheets` are sent once each and shared by id, so a page with a thousand components using the same sheet only sends it once.
- **Frames.** Embedded pages (videos, demos, payment forms, ads) are separate documents, so the recorder is injected into every frame of the shared tab, including ones from other sites, and each frame streams its own snapshot and changes tagged with its frame id. Frames smaller than 40 by 40 pixels wait to record until they grow, since they're almost always tracking pixels, but playgrounds like MDN's swap in a hidden output frame and show it once it loads. Background tabs don't get laid out, so there a frame starts recording right away. A frame doesn't know which `<iframe>` element it lives in, so it asks its parent with `postMessage`, and the parent answers with that element's node id plus a random token naming the parent. The extension uses the tokens to work out the frame tree, and re-links frames whenever a parent takes a new snapshot. On the viewer, the mirror never loads a site's own iframe (`src`, `srcdoc` and `sandbox` are ignored); once a frame is linked, its `<iframe>` gets turned into another locked down mirror and the frame's stream is played into it. Clicks and typing inside a mirrored frame go back to that frame.
- **Canvas.** A canvas is just pixels, so there's no DOM to copy. The extension's page script wraps the drawing calls on 2D and WebGL contexts, and when a canvas gets drawn it copies it into a scaled down buffer in a microtask right after. That timing matters for WebGL, since without `preserveDrawingBuffer` the pixels get thrown away once the frame is shown, and reading them later just gives a blank canvas. Each canvas is then encoded with WebCodecs (H.264 High profile if the browser can, then Baseline, then VP8) at up to 15 frames a second, only when it changed, at the size it's shown on the host's screen times the screen's pixel density so it stays sharp on Retina, and the chunks go over the same data channel as everything else, so it works over the relay too. Viewers decode with `VideoDecoder` and draw into the mirrored `<canvas>`. This works wherever the canvas is, so viewers can scroll to a canvas the host hasn't looked at yet. Joining viewers ask for a keyframe, and nothing is captured while nobody is watching. Each viewer also reports which canvases and videos are on their screen (an `IntersectionObserver` over the mirror, with some margin), and the host only encodes those, with a keyframe as soon as one scrolls into view. Figma's homepage has a lot of Vimeo players, and encoding all of them pushed latency from about 180 ms to 1.5 s. Video codecs have no alpha channel, so a canvas with transparent parts used to come out with a black background, which made Stripe score lower with canvas streaming than without it. When a canvas has any transparent pixels, the host packs its color and its alpha side by side into one frame twice as wide, and the viewer splits them back apart in a small WebGL shader. A test page of translucent circles went from 56.5% to 100% fidelity. Canvases that drew images from other sites without permission can't be read, so viewers get a striped placeholder instead.
- **Videos the viewer can't load.** Players like Vimeo and YouTube stream through Media Source Extensions, so the `<video>` points at a `blob:` URL that only works inside the page that made it. Those videos (and ones fed a `MediaStream`) go through the same capture and encoder as canvases while they play. On the viewer, frames are drawn into a canvas whose `captureStream()` becomes the mirrored video's `srcObject`, so the video keeps its own layout, `object-fit` and rounded corners. Figma's homepage demos turned out to be Vimeo players inside a shadow root inside a cross-origin iframe, which is how I found this.
- **Video doesn't crowd out the page.** Frames are dropped for a viewer whose connection has more than 1 MB waiting, and only that stream asks for a new keyframe, so DOM changes and cursors stay fast on a slow link. An earlier version asked every stream for a keyframe at once, which sent a burst big enough to trigger more dropping, and video stalled in a loop. Periodic keyframes are staggered for the same reason. Viewers on the relay get lighter video (up to 960 px and 800 kbps), and once everyone is direct it goes back to full quality (up to 1920 px and 4 Mbps). Video is also sent without gzip, since compressed video doesn't shrink and compressing it just takes time from everything else.
- **Background host tabs.** Chrome runs timers in a background tab about once a second, which turned video into a slideshow whenever the viewer was the active tab. While a viewer is watching something, the offscreen document sends the page a tick 15 times a second over the extension port, and the capture loop runs on those ticks when the tab is hidden. Port messages aren't throttled the way timers are.
- **Lazy frames.** Sites like Figma only load embeds once the host scrolls near them, so a viewer scrolling ahead used to see blank boxes. Viewers report which frames are near their screen too, and the host switches those `loading="lazy"` frames to eager so they load and get mirrored without the host scrolling.
- **Media.** Play state and position of `<video>` and `<audio>` are copied. Viewer media is always muted and plays inline, and a paused video gets played and paused once so iPhones show its first frame instead of nothing.

### The extension

Nothing runs on a tab until you share it. Sharing injects two scripts. One runs in the page's own world and patches `insertRule`, `attachShadow` and `adoptedStyleSheets`, since content scripts live in an isolated world and can't see the page's own calls. It reports to the recorder through DOM events. The recorder runs in the isolated world and streams over a port to an offscreen document, which holds the peer connections because MV3 service workers can't use WebRTC and get killed when idle. The background worker only handles sharing, stopping and re-injecting after each navigation.

### Networking

- **Direct when possible.** Page data goes straight from the host's browser to each viewer over WebRTC data channels. The Worker and its Durable Object only pass offers and ICE candidates between peers.
- **Relay first, then direct.** Some networks (a lot of phone carriers, school and office wifi) block direct connections, and even when they don't, setting one up takes a while. So viewers start on the relay right away. The same Durable Object forwards frames over the WebSocket they already have open, tagged with the viewer's id. The direct attempt runs in the background, and when it connects the viewer switches over and gets a fresh snapshot down the new path. The viewer also opens its WebSocket before setting up the mirror frame, so connecting and setup overlap. It shows "ready in X ms" until the first latency numbers come in. Add `?relay` to a viewer link to force the relay.
- **Framing.** Messages are gzipped and split into 64 KB frames.
- **Late joiners and slow viewers.** The host keeps the latest snapshot plus every batch since, so someone joining late gets caught up without re-snapshotting the page for everyone. A viewer that falls behind gets a fresh catch-up instead of an ever growing buffer.
- **Latency.** Each batch carries the time of its first DOM change. Viewers estimate the clock offset to the host with pings and measure until the change is painted. The viewer shows the p50 and round trip time in its header.

If you'd rather use a TURN relay, create a TURN key under Realtime in the Cloudflare dashboard and set `TURN_KEY_ID` and `TURN_KEY_API_TOKEN` with `wrangler secret put`. The Worker then hands out short lived TURN credentials to people in a room.

### The viewer

- **Isolation.** The mirror lives in an iframe whose Content Security Policy is `script-src 'none'` with no frames, objects, workers or form targets, so nothing from the site can run on the viewer's side even if something slipped past the serializer. Mirrored frames are nested mirrors with the same policy, never the site's real frames. I first used a sandbox with scripts turned off, but Safari then also refuses to run the viewer's own event listeners on that frame, so taps from iPhones did nothing. A test injects a script, an inline handler, a `javascript:` link and an iframe into the mirror and checks none of them run or load.
- **Ordering.** Batches are applied in order, and a skipped one is detected by its sequence number so the viewer can ask for a fresh snapshot.
- **Follow mode.** The host's scroll position is sent as an element plus how far its top is from the top of the screen, not as a pixel offset, so viewers land on the same content even if their fonts make the page a bit taller. Fixed and sticky headers are skipped when picking that element since they don't move. Scrollable boxes inside the page (chat panels, sidebars) send their own scroll position by node id, and people who join late get the current positions too.
- **Names.** Each viewer tab keeps a random client id in session storage, so reconnecting or reloading keeps the same guest name and color.

### Fonts and icons

Browsers only let a page use a font from another origin if the font server allows it, and plenty of sites serve fonts that only work on their own domain. On the viewer's origin they'd fall back to a default font and icon fonts would show empty boxes. Icons drawn with CSS `mask-image` have the same problem, since masks are fetched with CORS too, and without them the icon just disappears. So the viewer page has a service worker that catches the mirror's font and CORS image requests and asks the host for them over the same connection. The host fetches the font from inside the shared page first, so the request looks exactly like the page loading its own font (same origin, cookies and referrer), and only falls back to fetching from the extension if that fails. When a font can't be fetched, the reason shows up in the viewer's console.

Fetching from the host means it also works for fonts behind a login or on a company network, but it also means a viewer could ask the host's browser to fetch anything. So the host only fetches URLs its page already loaded or declared as a font itself (checked against the page's resource timing entries and the `@font-face` rules in its own stylesheets, since heavy pages fill up the browser's list of loaded files), only over http or https, and only passes it on if the bytes start with a real font or image signature. A test makes a viewer ask for a font the page never loaded and checks the host never requests it.

### Shared control

Viewers send what they did as a mirror node id plus where inside that element they were, not screen coordinates, so a click lands on the same element even if the layouts differ slightly. The host replays it with the full event sequence (pointerdown, mousedown, focus, pointerup, mouseup, click), so default actions like following links and toggling checkboxes still happen. Typing goes through the native value setter and an input event, which is what React and friends listen for, and Enter submits the form. The field a viewer is typing in ignores echoes from the host so their caret doesn't jump.

Rich text editors (CodeMirror, ProseMirror and anything else built on `contenteditable`) work differently, since they ignore value setters and watch the DOM instead. The viewer cancels its own `beforeinput` so its copy never drifts from the host, and sends the edit as a node id plus offset range and an input type. The host puts its selection there and runs the same edit through `execCommand`, which the editor handles like real typing. Then it reports where its caret ended up so the viewer can put theirs in the same place. Only one edit is in flight at a time and keystrokes typed meanwhile get merged, so fast typing over a slow connection still lands in order. A test drives a real CodeMirror editor this way.

Control is off by default and the host enforces it, so a viewer can't just send control messages anyway. Password fields can't be typed into remotely.

Cursors are anchored the same way. On the host page they're drawn in a `<tandem-overlay>` element that the recorder skips, so they never get mirrored back. Phones don't have a pointer between taps, so touch viewers get a fading ring per tap instead of a cursor.

## Tests

```bash
pnpm install
pnpm --filter @tandem/mirror exec playwright install chromium webkit
pnpm test
```

- **Engine tests** run in real Chromium with Vitest browser mode. The property test generates random batches of DOM mutations (inserts, removals, moves between parents, attribute and text changes, script nodes, shadow roots attached mid-batch) and checks the mirror matches the host exactly after every flush. Every bug it found is kept as a fixed case in `test/regressions.test.ts`.
- **End to end tests** build the extension, start the real Worker with Wrangler, load the extension into Chromium, share local pages and watch them over WebRTC from separate browsers. They cover following the host's window size, iframes (another origin, two levels deep, live changes, clicks, navigation, skipping tracking pixels), the font and mask icon proxy and its safety check, following scroll inside boxes, DOM changes, injected CSS, shadow roots, form input, navigation, the back button, late joiners, stopping, follow mode, names surviving a reload, shared control (clicks, typing, Enter, hover menus, the password rule, turning control off, fast typing into `contenteditable`), cursors and taps, streaming 2D and WebGL canvases (including one below the host's screen, and for late joiners) a stream-fed video inside a shadow root inside a frame from another site, DOM latency and frame rate staying up while four busy videos stream, lighter video on the relay and full quality once everyone is direct, a lazy frame loading on the host once only the viewer scrolls to it, isolation, latency, falling back to the relay when WebRTC is blocked, and switching from relay to direct when it's slow. One test runs the viewer in WebKit, Safari's engine.

## Benchmark

```bash
pnpm bench
pnpm bench --sites my-sites.txt --seconds 20 --runs 5
```

For every site in `bench/sites.txt` it loads the page, starts recording, scrolls for a while, rebuilds the page in a second tab from the snapshot and the recorded batches, plays each canvas's latest video frames into it, and compares screenshots. The second tab runs on its own https origin like the real viewer, so the site's files are requested cross-site the same way, and any stylesheet that fails to load there gets printed. Media is paused and animations are frozen on both sides first so timing doesn't count as a difference. Each site runs three times and the median is reported, since ads and live content make single runs noisy. It reports visual fidelity, snapshot time and size, mutation records vs emitted ops, and bandwidth per minute. Results go to `bench/results/`.

The viewer loads fonts and CORS images (like mask icons) through a proxy that adds CORS headers (turn it off with `--no-proxy`), which does the same job as the extension's proxy without needing a live connection. Canvas frames are played into the rebuilt page too (turn that off with `--no-canvas` to compare).

## What doesn't work yet

- WebGPU canvases, canvases drawn from a worker with `OffscreenCanvas`, canvases that drew images from other sites without permission, and DRM video.
- Inside embedded frames, cursors and scroll position aren't shared yet (clicks and typing are).
- Frames that are already loaded when you share only show up once they're injected, which takes a moment, and frames from extensions or `chrome://` stay blank.
- Fonts added with JavaScript (the `FontFace` API) instead of CSS aren't mirrored.
- Plain images that refuse to load on other sites (rare) still show up broken, since the proxy only handles fonts and CORS images.
- Sites that only accept real user input ignore remote clicks.
- Typing with an input method (Chinese, Japanese, Korean) into rich text editors, and undo in them, isn't sent yet. Editors drawn on a canvas, like Google Docs, can't be typed into.
- `chrome://` pages and the Chrome Web Store can't be shared.

## Layout

```
packages/mirror   serializer, change recorder, mirror, input replay, scroll anchors
packages/wire     wire format (gzip and framing for data channels)
apps/extension    Chrome extension (WXT)
apps/web          signaling server (Cloudflare Worker) and viewer page
bench             real-site benchmark
```
