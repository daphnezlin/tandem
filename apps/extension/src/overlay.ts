import { elementOf, pointFor, type NodeRegistry } from "@tandem/mirror";
import type { Cursor } from "@tandem/wire";

const ARROW = `<svg width="18" height="22" viewBox="0 0 18 22"><path d="M2 2l14 8.5-6.5 1.8L6.6 19z" fill="currentColor" stroke="white" stroke-width="1.5" stroke-linejoin="round"/></svg>`;

const STYLE = `
:host { all: initial; position: fixed; inset: 0; pointer-events: none; z-index: 2147483647; }
.cursor { position: fixed; left: 0; top: 0; will-change: transform; }
.cursor[hidden] { display: none; }
.tap { position: fixed; left: 0; top: 0; }
.tap .ring { position: absolute; left: -14px; top: -14px; width: 28px; height: 28px; border: 3px solid currentColor; border-radius: 50%; box-sizing: border-box; animation: tap 900ms ease-out forwards; }
.tap .name { animation: fade 900ms ease-out forwards; }
@keyframes tap { from { transform: scale(0.4); opacity: 1; } to { transform: scale(1.6); opacity: 0; } }
@keyframes fade { 70% { opacity: 1; } to { opacity: 0; } }
.name { position: absolute; left: 14px; top: 18px; padding: 2px 6px; border-radius: 4px; color: white; font: 600 11px system-ui, sans-serif; white-space: nowrap; }
`;

export class Overlay {
  private host = document.createElement("tandem-overlay");
  private root = this.host.attachShadow({ mode: "open" });
  private cursors: Cursor[] = [];
  private drawn = new Map<string, HTMLElement>();
  private frame = 0;

  constructor(private registry: () => NodeRegistry | null) {
    const style = document.createElement("style");
    style.textContent = STYLE;
    this.root.append(style);
  }

  render(cursors: Cursor[]) {
    this.cursors = cursors;
    const live = new Set(cursors.map((cursor) => cursor.peer));
    for (const [peer, el] of this.drawn) {
      if (live.has(peer)) continue;
      el.remove();
      this.drawn.delete(peer);
    }
    if (!this.frame) this.frame = requestAnimationFrame(this.tick);
  }

  tap(cursor: Cursor) {
    this.host.dataset.taps = String(Number(this.host.dataset.taps ?? 0) + 1);
    const target = elementOf(this.registry()?.node(cursor.id));
    if (!target?.isConnected) {
      this.host.dataset.missed = String(cursor.id);
      return;
    }
    if (!this.host.isConnected) document.documentElement.append(this.host);
    const { x, y } = pointFor(target, cursor.fx, cursor.fy);
    const el = document.createElement("div");
    el.className = "tap";
    el.style.color = cursor.color;
    el.style.transform = `translate(${x}px, ${y}px)`;
    el.innerHTML = `<div class="ring"></div><span class="name"></span>`;
    const name = el.querySelector<HTMLElement>(".name")!;
    name.textContent = cursor.name;
    name.style.background = cursor.color;
    this.root.append(el);
    setTimeout(() => el.remove(), 900);
  }

  remove() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.host.remove();
  }

  private draw(cursor: Cursor): HTMLElement {
    let el = this.drawn.get(cursor.peer);
    if (!el) {
      el = document.createElement("div");
      el.className = "cursor";
      el.innerHTML = `${ARROW}<span class="name"></span>`;
      this.root.append(el);
      this.drawn.set(cursor.peer, el);
    }
    el.style.color = cursor.color;
    const name = el.querySelector<HTMLElement>(".name")!;
    name.textContent = cursor.name;
    name.style.background = cursor.color;
    return el;
  }

  private tick = () => {
    this.frame = 0;
    if (!this.cursors.length) return;
    if (!this.host.isConnected) document.documentElement.append(this.host);
    const registry = this.registry();
    for (const cursor of this.cursors) {
      const el = this.draw(cursor);
      const target = elementOf(registry?.node(cursor.id));
      el.hidden = !target?.isConnected;
      if (!target?.isConnected) continue;
      const { x, y } = pointFor(target, cursor.fx, cursor.fy);
      el.style.transform = `translate(${x - 2}px, ${y - 2}px)`;
    }
    this.frame = requestAnimationFrame(this.tick);
  };
}
