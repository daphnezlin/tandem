# tandem

Use any website together. One person shares a tab, everyone else opens a link and sees it live, and anyone with control can click, type and navigate while the whole group follows.

Work in progress. Right now you can share a tab and watch it mirrored live in a viewer tab on the same computer. Networking and shared control come next.

## Try it

```bash
pnpm install
pnpm --filter @tandem/extension build
```

Open `chrome://extensions`, turn on Developer mode, click Load unpacked and pick `apps/extension/.output/chrome-mv3`. Go to any site, click the Tandem icon and hit Share this tab. A viewer tab opens next to it and follows along as you scroll the page, open menus, type, and click to other pages.

## How the mirror works

- **Snapshot.** Every node gets a numeric id. The page is serialized as a tree with absolute URLs, current form values, and no scripts or inline event handlers. Password and card fields are masked before anything leaves the page.
- **Change stream.** A `MutationObserver` collects changes, and each flush reduces them to their net effect: nodes added and removed in the same flush disappear, repeated attribute and text changes collapse into one op, and moved nodes are removed and re-added.
- **Styles added by JavaScript.** Libraries like emotion and styled-components insert rules with `insertRule`, so the `<style>` tag looks empty in the DOM. The recorder reads those rules from the CSSOM in the snapshot and patches `insertRule`/`deleteRule` to stream later changes.
- **Shadow DOM.** Open shadow roots are serialized with their host and observed like the rest of the page. `attachShadow` is patched so roots attached later get streamed too. Constructed stylesheets in `adoptedStyleSheets` are sent once each and shared by id, so a page with a thousand components using the same sheet only sends it once.
- **Media.** Play state and position of `<video>` and `<audio>` are copied. Viewer media is always muted.
- **Ordering.** New subtrees are emitted in reverse document order, so every insert's `before` sibling already exists on the viewer.
- **Extension.** Nothing runs on a tab until you share it. Sharing injects two scripts. One runs in the page's own world and patches `insertRule`, `attachShadow` and `adoptedStyleSheets`, since content scripts live in an isolated world and can't see the page's calls. It reports to the recorder through DOM events. The recorder runs in the isolated world and streams over a port to the background worker, which relays to every viewer of that tab and re-injects after each navigation.
- **Mirror.** The viewer applies the snapshot and then each batch in order. A skipped batch is detected by its sequence number so the viewer can ask for a fresh snapshot.

## Tests

```bash
pnpm install
pnpm --filter @tandem/mirror exec playwright install chromium
pnpm test
```

The extension has an end to end test that builds it, loads it into Chromium, shares a local page and checks that the viewer keeps up with DOM changes, injected CSS, shadow roots, form input and navigation.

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
apps/extension    Chrome extension (WXT)
bench             real-site benchmark
```
