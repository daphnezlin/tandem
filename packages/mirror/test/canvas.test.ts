import { describe, expect, it } from "vitest";
import { CanvasCapture, CanvasPlayer, type CanvasMessage, type Source } from "../src/index.ts";
import { frame } from "./helpers.ts";

const centerColor = (canvas: HTMLCanvasElement) => {
  const probe = document.createElement("canvas");
  probe.width = canvas.width;
  probe.height = canvas.height;
  const context = probe.getContext("2d")!;
  context.drawImage(canvas, 0, 0);
  return [...context.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data];
};

const near = (actual: number[], expected: number[]) => actual.every((value, i) => Math.abs(value - expected[i]!) < 40);

async function setup(html: string) {
  const host = await frame(html);
  const win = host.defaultView as Window & typeof globalThis;
  const sent: { canvas: Source; message: CanvasMessage }[] = [];
  const capture = new CanvasCapture(win, (canvas, message) => sent.push({ canvas, message }), { fps: 30 });
  capture.install();
  const viewer = await frame("<html><body></body></html>");
  const keys = { asked: 0 };
  const player = new CanvasPlayer(() => keys.asked++);
  const copies = new Map<Source, HTMLCanvasElement>();
  const copyOf = (canvas: Source) => {
    let copy = copies.get(canvas);
    if (!copy) {
      copy = viewer.createElement("canvas");
      copy.width = canvas.width;
      copy.height = canvas.height;
      viewer.body.append(copy);
      copies.set(canvas, copy);
    }
    return copy;
  };
  let played = 0;
  const pump = () => {
    for (const { canvas, message } of sent.splice(0)) {
      player.play(canvas.id, message, () => copyOf(canvas));
      played++;
    }
  };
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) {
      pump();
      await new Promise((done) => setTimeout(done, 30));
    }
    pump();
    return check();
  };
  return { host, win, capture, player, copyOf, until, sent, keys, played: () => played };
}

describe("canvas streaming", () => {
  it("streams a 2D canvas drawn before sharing and keeps up with later drawing", async () => {
    const { host, capture, copyOf, until } = await setup(`<html><body><canvas id="c" width="200" height="120"></canvas>
      <script>const c = document.getElementById("c").getContext("2d"); c.fillStyle = "rgb(255,0,0)"; c.fillRect(0, 0, 200, 120);</script></body></html>`);
    capture.start();
    const canvas = host.getElementById("c") as HTMLCanvasElement;
    expect(await until(() => near(centerColor(copyOf(canvas)), [255, 0, 0, 255]))).toBe(true);
    const context = canvas.getContext("2d")!;
    context.fillStyle = "rgb(0,0,255)";
    context.fillRect(0, 0, 200, 120);
    expect(await until(() => near(centerColor(copyOf(canvas)), [0, 0, 255, 255]))).toBe(true);
    capture.stop();
  });

  it("keeps a canvas's transparent parts transparent, even though the video codec has no alpha", async () => {
    const { host, capture, copyOf, until } = await setup(`<html><body><canvas id="c" width="200" height="100"></canvas>
      <script>const c = document.getElementById("c").getContext("2d"); c.fillStyle = "rgb(255,0,0)"; c.fillRect(0, 0, 100, 100);</script></body></html>`);
    capture.start();
    const canvas = host.getElementById("c") as HTMLCanvasElement;
    const at = (x: number, y: number) => {
      const copy = copyOf(canvas);
      const probe = document.createElement("canvas");
      probe.width = copy.width;
      probe.height = copy.height;
      const context = probe.getContext("2d")!;
      context.drawImage(copy, 0, 0);
      return [...context.getImageData(x, y, 1, 1).data];
    };
    expect(await until(() => near(at(50, 50), [255, 0, 0, 255]))).toBe(true);
    expect(at(150, 50)[3]).toBeLessThan(20);
    expect(at(10, 50)[3]).toBeGreaterThan(240);
    capture.stop();
  });

  it("captures WebGL right after it draws, even off screen and without preserveDrawingBuffer", async () => {
    const { host, win, capture, copyOf, until } = await setup(`<html><body><div style="height:3000px"></div><canvas id="g" width="160" height="160"></canvas></body></html>`);
    capture.start();
    const canvas = host.getElementById("g") as HTMLCanvasElement;
    const gl = canvas.getContext("webgl", { preserveDrawingBuffer: false })!;
    let frames = 0;
    const draw = () => {
      gl.clearColor(0, 1, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (++frames < 30) win.requestAnimationFrame(draw);
    };
    win.requestAnimationFrame(draw);
    expect(await until(() => near(centerColor(copyOf(canvas)), [0, 255, 0, 255]))).toBe(true);
    capture.stop();
  });

  it("sends a fresh keyframe when asked, so late viewers can start", async () => {
    const { host, capture, until, sent } = await setup(`<html><body><canvas id="c" width="100" height="100"></canvas>
      <script>document.getElementById("c").getContext("2d").fillRect(0, 0, 100, 100);</script></body></html>`);
    capture.start();
    for (let i = 0; i < 50 && sent.length === 0; i++) await new Promise((done) => setTimeout(done, 20));
    expect(sent.length).toBeGreaterThan(0);
    await new Promise((done) => setTimeout(done, 200));
    sent.splice(0);
    capture.requestKey();
    for (let i = 0; i < 50 && !sent.some((s) => s.message.kind === "frame" && s.message.key); i++) await new Promise((done) => setTimeout(done, 20));
    const key = sent.find((s) => s.message.kind === "frame" && s.message.key);
    expect(key?.canvas).toBe(host.getElementById("c"));
    capture.stop();
  });

  it("streams videos the viewer can't load itself, like ones fed by a blob or a stream", async () => {
    const { host, win, capture, sent } = await setup(`<html><body><canvas id="source" width="160" height="120"></canvas><video id="v" muted playsinline></video></body></html>`);
    const source = host.getElementById("source") as HTMLCanvasElement;
    const paint = source.getContext("2d")!;
    const video = host.getElementById("v") as HTMLVideoElement;
    let color = "rgb(255,160,0)";
    const loop = () => {
      paint.fillStyle = color;
      paint.fillRect(0, 0, 160, 120);
      win.requestAnimationFrame(loop);
    };
    loop();
    video.srcObject = source.captureStream(30);
    await video.play();
    capture.start();
    const viewer = await frame("<html><body></body></html>");
    const mirrored = viewer.createElement("video");
    mirrored.width = 160;
    mirrored.height = 120;
    viewer.body.append(mirrored);
    const player = new CanvasPlayer(() => {});
    const seen = () => {
      if (mirrored.readyState < 2) return [0, 0, 0, 0];
      const probe = document.createElement("canvas");
      probe.width = 16;
      probe.height = 16;
      const context = probe.getContext("2d")!;
      context.drawImage(mirrored, 0, 0, 16, 16);
      return [...context.getImageData(8, 8, 1, 1).data];
    };
    const showing = async (expected: number[]) => {
      for (let i = 0; i < 150; i++) {
        for (const { canvas, message } of sent.splice(0)) if (canvas === video) player.play("v", message, () => mirrored);
        if (near(seen(), expected)) return true;
        await new Promise((done) => setTimeout(done, 30));
      }
      return false;
    };
    expect(await showing([255, 160, 0, 255])).toBe(true);
    color = "rgb(0,120,255)";
    expect(await showing([0, 120, 255, 255])).toBe(true);
    capture.stop();
  });

  it("marks canvases that drew images from other sites without permission as blocked", async (context) => {
    const { host, capture, sent } = await setup(`<html><body><canvas id="c" width="64" height="64"></canvas></body></html>`);
    const canvas = host.getElementById("c") as HTMLCanvasElement;
    const other = new URL("/test/fixtures/red.svg", location.origin);
    other.hostname = other.hostname === "localhost" ? "127.0.0.1" : "localhost";
    const image = new Image();
    image.src = other.href;
    const loaded = await image.decode().then(() => true, () => false);
    if (!loaded) context.skip("this machine's test server only answers on one hostname, so there's no second origin to load from");
    capture.start();
    canvas.getContext("2d")!.drawImage(image, 0, 0);
    expect(() => canvas.toDataURL()).toThrow();
    for (let i = 0; i < 50 && !sent.some((s) => s.message.kind === "blocked"); i++) await new Promise((done) => setTimeout(done, 20));
    expect(sent.map((s) => s.message.kind)).toEqual(["blocked"]);
    capture.stop();
  });
});
