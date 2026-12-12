export const CANVAS_EVENT = "tandem-canvas";
export const CANVAS_CONTROL = "tandem-canvas-control";
export const CANVAS_SHOW = "tandem-canvas-show";

export type CanvasMessage =
  | { kind: "frame"; key: boolean; ts: number; data: string; codec?: string; width?: number; height?: number; alpha?: boolean }
  | { kind: "blocked" };

export type CaptureOptions = { fps?: number; maxSide?: number; keyEvery?: number; onlyShown?: boolean };

type Win = Window & typeof globalThis;

export type Source = HTMLCanvasElement | HTMLVideoElement;

type Capture = {
  el: Source;
  scratch: OffscreenCanvas | null;
  width: number;
  height: number;
  fresh: boolean;
  blocked: boolean;
  needKey: boolean;
  last: number;
  lastKey: number;
  encoder: VideoEncoder | null;
  codec: string | null;
  encodedWidth: number;
  encodedHeight: number;
  configuring: boolean;
  alpha: boolean;
  alphaChecked: number;
  packed: OffscreenCanvas | null;
  mask: OffscreenCanvas | null;
};

const DRAW_2D = ["fill", "fillRect", "fillText", "stroke", "strokeRect", "strokeText", "drawImage", "putImageData", "clearRect", "reset"];
const DRAW_GL = ["drawArrays", "drawElements", "clear", "drawArraysInstanced", "drawElementsInstanced", "drawRangeElements"];
const CODECS = ["avc1.640028", "avc1.42E028", "vp8", "vp09.00.10.08"];
const MIN_SIDE = 32;
const supported = new Map<string, Promise<string | null>>();

function pickCodec(width: number, height: number, bitrate: number, fps: number): Promise<string | null> {
  const size = `${width}x${height}`;
  let found = supported.get(size);
  if (!found) {
    found = (async () => {
      for (const codec of CODECS) {
        try {
          const { supported: ok } = await VideoEncoder.isConfigSupported(encoderConfig(codec, width, height, bitrate, fps));
          if (ok) return codec;
        } catch {}
      }
      return null;
    })();
    supported.set(size, found);
  }
  return found;
}

function encoderConfig(codec: string, width: number, height: number, bitrate: number, fps: number): VideoEncoderConfig {
  return {
    codec,
    width,
    height,
    bitrate,
    framerate: fps,
    latencyMode: "realtime",
    ...(codec.startsWith("avc1") ? { avc: { format: "annexb" as const } } : {}),
  };
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export class CanvasCapture {
  private active = false;
  private dirty = new Set<Source>();
  private queued = false;
  private ticking: ReturnType<typeof setTimeout> | null = null;
  private captures = new Map<Source, Capture>();
  private rescan: ReturnType<typeof setInterval> | null = null;
  private filtered = false;
  private wanted = new WeakSet<Source>();
  readonly stats = { sources: 0, videos: 0, encoded: 0, blocked: 0, codec: "", lastError: "", quality: "high", size: "" };
  private fps: number;
  private maxSide: number;
  private high = true;
  private keyEvery: number;

  constructor(
    private win: Win,
    private emit: (el: Source, message: CanvasMessage) => void,
    options: CaptureOptions = {},
  ) {
    this.fps = options.fps ?? 15;
    this.maxSide = options.maxSide ?? 1920;
    this.keyEvery = options.keyEvery ?? 3000;
    this.filtered = options.onlyShown ?? false;
  }

  install(): void {
    const mark = this.mark;
    const patch = (proto: object | undefined, names: string[]) => {
      if (!proto) return;
      for (const name of names) {
        const original = (proto as Record<string, unknown>)[name];
        if (typeof original !== "function") continue;
        (proto as Record<string, unknown>)[name] = function (this: { canvas?: unknown }, ...args: unknown[]) {
          const result = (original as (...rest: unknown[]) => unknown).apply(this, args);
          mark(this.canvas);
          return result;
        };
      }
    };
    patch(this.win.CanvasRenderingContext2D?.prototype, DRAW_2D);
    patch(this.win.WebGLRenderingContext?.prototype, DRAW_GL);
    patch(this.win.WebGL2RenderingContext?.prototype, DRAW_GL);
    patch(this.win.ImageBitmapRenderingContext?.prototype, ["transferFromImageBitmap"]);
    const canvasProto = this.win.HTMLCanvasElement.prototype;
    for (const name of ["width", "height"]) {
      const descriptor = Object.getOwnPropertyDescriptor(canvasProto, name);
      if (!descriptor?.set) continue;
      const set = descriptor.set;
      Object.defineProperty(canvasProto, name, {
        ...descriptor,
        set(this: HTMLCanvasElement, value: number) {
          set.call(this, value);
          mark(this);
        },
      });
    }
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    for (const el of this.sources()) {
      if (el instanceof this.win.HTMLVideoElement) this.watchVideo(el);
      else this.snap(el, true);
    }
    this.win.document.addEventListener("loadeddata", this.onMedia, true);
    this.win.document.addEventListener("play", this.onMedia, true);
    this.win.document.addEventListener("seeked", this.onMedia, true);
    this.rescan = setInterval(() => {
      for (const el of this.sources()) if (el instanceof this.win.HTMLVideoElement && !this.captures.has(el)) this.watchVideo(el);
      this.stats.sources = this.captures.size;
      this.stats.videos = [...this.captures.keys()].filter((el) => el.tagName === "VIDEO").length;
      this.schedule();
    }, 2000);
    (this.win as unknown as { __tandemCanvas: unknown }).__tandemCanvas = this.stats;
    this.schedule();
  }

  private onMedia = (event: Event) => {
    const target = event.composedPath()[0];
    if (target instanceof this.win.HTMLVideoElement) {
      this.watchVideo(target);
      this.schedule();
    }
  };

  private watchVideo(video: HTMLVideoElement): void {
    if (!streamable(video)) return;
    this.snap(video, false);
  }

  stop(): void {
    this.active = false;
    this.win.document.removeEventListener("loadeddata", this.onMedia, true);
    this.win.document.removeEventListener("play", this.onMedia, true);
    this.win.document.removeEventListener("seeked", this.onMedia, true);
    if (this.rescan) clearInterval(this.rescan);
    this.rescan = null;
    this.dirty.clear();
    if (this.ticking) clearTimeout(this.ticking);
    this.ticking = null;
    for (const capture of this.captures.values()) this.close(capture);
    this.captures.clear();
  }

  setQuality(high: boolean): void {
    if (high === this.high) return;
    this.high = high;
    this.stats.quality = high ? "high" : "low";
    for (const capture of this.captures.values()) {
      capture.encodedWidth = 0;
      capture.needKey = true;
    }
    this.schedule();
  }

  pulse(): void {
    if (!this.active || this.win.document.visibilityState !== "hidden") return;
    if (this.ticking) clearTimeout(this.ticking);
    this.ticking = null;
    this.tick();
  }

  keyFor(el: Source): void {
    const capture = this.captures.get(el);
    if (!capture || capture.blocked) return;
    capture.needKey = true;
    if (capture.scratch) capture.fresh = true;
    this.schedule();
  }

  show(el: Source, visible: boolean): void {
    this.filtered = true;
    if (!visible) {
      this.wanted.delete(el);
      return;
    }
    this.wanted.add(el);
    const capture = this.captures.get(el);
    if (capture && !capture.blocked) {
      capture.needKey = true;
      if (capture.scratch) capture.fresh = true;
    } else if (!capture && this.active) {
      if (el instanceof this.win.HTMLVideoElement) this.watchVideo(el);
      else this.snap(el, true);
    }
    if (capture?.blocked) this.emit(el, { kind: "blocked" });
    this.schedule();
  }

  private isWanted(el: Source): boolean {
    return !this.filtered || this.wanted.has(el);
  }

  requestKey(): void {
    for (const capture of this.captures.values()) {
      capture.needKey = true;
      if (capture.scratch && !capture.blocked) capture.fresh = true;
      if (capture.blocked) this.emit(capture.el, { kind: "blocked" });
    }
    this.schedule();
  }

  private mark = (canvas: unknown) => {
    if (!this.active || !(canvas instanceof this.win.HTMLCanvasElement) || this.dirty.has(canvas)) return;
    this.dirty.add(canvas);
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(this.snapDirty);
  };

  private snapDirty = () => {
    this.queued = false;
    const canvases = [...this.dirty];
    this.dirty.clear();
    for (const canvas of canvases) this.snap(canvas, false);
    this.schedule();
  };

  private sources(): Source[] {
    const found: Source[] = [];
    const walk = (root: Document | ShadowRoot) => {
      for (const el of root.querySelectorAll("*")) {
        if (el instanceof this.win.HTMLCanvasElement || el instanceof this.win.HTMLVideoElement) found.push(el);
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(this.win.document);
    return found;
  }

  private capture(el: Source): Capture {
    let capture = this.captures.get(el);
    if (!capture) {
      capture = {
        el,
        scratch: null,
        width: 0,
        height: 0,
        fresh: false,
        blocked: false,
        needKey: true,
        last: 0,
        lastKey: 0,
        encoder: null,
        codec: null,
        encodedWidth: 0,
        encodedHeight: 0,
        configuring: false,
        alpha: false,
        alphaChecked: -Infinity,
        packed: null,
        mask: null,
      };
      this.captures.set(el, capture);
    }
    return capture;
  }

  private snap(el: Source, initial: boolean): void {
    const [sourceWidth, sourceHeight] = sizeOf(el);
    if (!el.isConnected || sourceWidth < MIN_SIDE || sourceHeight < MIN_SIDE) return;
    const capture = this.capture(el);
    if (capture.blocked) return;
    const longest = Math.max(sourceWidth, sourceHeight);
    const box = el.getBoundingClientRect();
    const shown = Math.max(box.width, box.height) * (this.win.devicePixelRatio || 1);
    const cap = this.high ? this.maxSide : Math.min(this.maxSide, 960);
    const scale = Math.min(1, cap / longest, shown > 0 ? Math.max(shown, MIN_SIDE * 4) / longest : 1, capture.alpha ? cap / 2 / sourceWidth : 1);
    const width = Math.max(2, Math.floor((sourceWidth * scale) / 2) * 2);
    const height = Math.max(2, Math.floor((sourceHeight * scale) / 2) * 2);
    if (!capture.scratch || capture.width !== width || capture.height !== height) {
      capture.scratch = new OffscreenCanvas(width, height);
      capture.width = width;
      capture.height = height;
    }
    const context = capture.scratch.getContext("2d");
    if (!context) return;
    try {
      context.globalCompositeOperation = "copy";
      context.drawImage(el, 0, 0, width, height);
    } catch {
      return;
    }
    if (initial && this.blank(capture)) return;
    capture.fresh = true;
  }

  private blank(capture: Capture): boolean {
    const probe = new OffscreenCanvas(8, 8);
    const context = probe.getContext("2d", { willReadFrequently: true });
    if (!context || !capture.scratch) return true;
    context.drawImage(capture.scratch, 0, 0, 8, 8);
    try {
      const pixels = context.getImageData(0, 0, 8, 8).data;
      for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) return false;
      return true;
    } catch {
      this.block(capture);
      return true;
    }
  }

  private block(capture: Capture): void {
    if (capture.blocked) return;
    capture.blocked = true;
    capture.fresh = false;
    this.stats.blocked++;
    this.close(capture);
    this.emit(capture.el, { kind: "blocked" });
  }

  private schedule(): void {
    if (this.ticking || !this.active) return;
    let wait = Infinity;
    const now = performance.now();
    for (const capture of this.captures.values()) {
      if ((capture.fresh || playing(capture.el)) && this.isWanted(capture.el)) wait = Math.min(wait, Math.max(0, capture.last + 1000 / this.fps - now));
    }
    if (wait === Infinity) return;
    this.ticking = setTimeout(this.tick, wait);
  }

  private tick = () => {
    this.ticking = null;
    if (!this.active) return;
    const now = performance.now();
    for (const capture of [...this.captures.values()]) {
      if (!capture.el.isConnected) {
        this.close(capture);
        this.captures.delete(capture.el);
        continue;
      }
      try {
        const wanted = this.isWanted(capture.el);
        if (wanted && playing(capture.el) && !capture.blocked && now - capture.last >= 1000 / this.fps - 1) this.snap(capture.el, false);
        if (!wanted || !capture.fresh || capture.blocked || now - capture.last < 1000 / this.fps - 1) continue;
        this.encode(capture, now);
      } catch (error) {
        this.stats.lastError = String(error).slice(0, 80);
        this.close(capture);
        capture.needKey = true;
      }
    }
    this.schedule();
  };

  private see(capture: Capture, now: number): void {
    if (now - capture.alphaChecked < 2000 || !capture.scratch) return;
    capture.alphaChecked = now;
    const probe = new OffscreenCanvas(16, 16);
    const context = probe.getContext("2d", { willReadFrequently: true });
    if (!context) return;
    context.drawImage(capture.scratch, 0, 0, 16, 16);
    let clear = false;
    try {
      const pixels = context.getImageData(0, 0, 16, 16).data;
      for (let i = 3; i < pixels.length && !clear; i += 4) clear = pixels[i]! < 250;
    } catch {
      return;
    }
    if (clear !== capture.alpha) {
      capture.alpha = clear;
      capture.needKey = true;
    }
  }

  private pack(capture: Capture): OffscreenCanvas {
    const { width, height, scratch } = capture;
    if (!capture.packed || capture.packed.width !== width * 2 || capture.packed.height !== height) {
      capture.packed = new OffscreenCanvas(width * 2, height);
      capture.mask = new OffscreenCanvas(width, height);
    }
    const mask = capture.mask!.getContext("2d")!;
    mask.globalCompositeOperation = "copy";
    mask.drawImage(scratch!, 0, 0);
    mask.globalCompositeOperation = "source-in";
    mask.fillStyle = "#fff";
    mask.fillRect(0, 0, width, height);
    mask.globalCompositeOperation = "destination-over";
    mask.fillStyle = "#000";
    mask.fillRect(0, 0, width, height);
    const packed = capture.packed.getContext("2d")!;
    packed.globalCompositeOperation = "source-over";
    packed.fillStyle = "#000";
    packed.fillRect(0, 0, width, height);
    packed.drawImage(scratch!, 0, 0);
    packed.drawImage(capture.mask!, width, 0);
    return capture.packed;
  }

  private encode(capture: Capture, now: number): void {
    if (!capture.scratch) return;
    this.see(capture, now);
    const encodeWidth = capture.alpha ? capture.width * 2 : capture.width;
    if (!capture.encoder || capture.encodedWidth !== encodeWidth || capture.encodedHeight !== capture.height) {
      this.configure(capture);
      return;
    }
    if (capture.encoder.encodeQueueSize > 2) return;
    let frame: VideoFrame;
    try {
      frame = new VideoFrame(capture.alpha ? this.pack(capture) : capture.scratch, { timestamp: Math.round(now * 1000) });
    } catch {
      this.block(capture);
      return;
    }
    const keyFrame = capture.needKey || now - capture.lastKey > this.keyEvery;
    capture.encoder.encode(frame, { keyFrame });
    this.stats.encoded++;
    frame.close();
    if (keyFrame) {
      capture.needKey = false;
      capture.lastKey = now;
    }
    capture.fresh = false;
    capture.last = now;
  }

  private configure(capture: Capture): void {
    if (capture.configuring) return;
    capture.configuring = true;
    this.close(capture);
    const alpha = capture.alpha;
    const width = alpha ? capture.width * 2 : capture.width;
    const height = capture.height;
    const bitrate = this.high
      ? Math.round(Math.min(4_000_000, Math.max(500_000, width * height * this.fps * 0.1)))
      : Math.round(Math.min(800_000, Math.max(150_000, width * height * this.fps * 0.05)));
    void pickCodec(width, height, bitrate, this.fps).then((codec) => {
      capture.configuring = false;
      if (codec) this.stats.codec = codec;
      else this.stats.lastError = `no codec for ${width}x${height}`;
      if (!codec || !this.active || this.captures.get(capture.el) !== capture) return;
      const encoder = new VideoEncoder({
        output: (chunk) => {
          const bytes = new Uint8Array(chunk.byteLength);
          chunk.copyTo(bytes);
          const key = chunk.type === "key";
          this.emit(capture.el, {
            kind: "frame",
            key,
            ts: chunk.timestamp,
            data: bytesToBase64(bytes),
            ...(key ? { codec, width, height, ...(alpha ? { alpha } : {}) } : {}),
          });
        },
        error: (error) => {
          this.stats.lastError = error.message.slice(0, 80);
          capture.encoder = null;
          capture.needKey = true;
        },
      });
      encoder.configure(encoderConfig(codec, width, height, bitrate, this.fps));
      capture.encoder = encoder;
      capture.codec = codec;
      capture.encodedWidth = width;
      capture.encodedHeight = height;
      this.stats.size = `${width}x${height}`;
      capture.needKey = true;
      capture.lastKey = performance.now() - Math.random() * this.keyEvery;
      this.schedule();
    });
  }

  private close(capture: Capture): void {
    if (capture.encoder && capture.encoder.state !== "closed") capture.encoder.close();
    capture.encoder = null;
  }
}

function sizeOf(el: Source): [number, number] {
  return el.tagName === "VIDEO" ? [(el as HTMLVideoElement).videoWidth, (el as HTMLVideoElement).videoHeight] : [el.width, el.height];
}

function streamable(video: HTMLVideoElement): boolean {
  if (video.srcObject) return true;
  const src = video.currentSrc || video.src;
  return src.startsWith("blob:") || src.startsWith("mediasource:");
}

function playing(el: Source): boolean {
  if (el.tagName !== "VIDEO") return false;
  const video = el as HTMLVideoElement;
  return !video.paused && !video.ended && video.readyState >= 2 && streamable(video);
}

export function installDispatchingCanvas(win: Win, options?: CaptureOptions): void {
  const flags = win as unknown as Record<symbol, boolean>;
  const key = Symbol.for("tandem.canvas");
  if (flags[key]) return;
  flags[key] = true;
  const capture = new CanvasCapture(
    win,
    (el, message) => el.dispatchEvent(new CustomEvent(CANVAS_EVENT, { detail: JSON.stringify(message), bubbles: true, composed: true })),
    options,
  );
  capture.install();
  win.document.addEventListener(CANVAS_CONTROL, (event) => {
    const command = (event as CustomEvent).detail;
    if (command === "start") capture.start();
    else if (command === "stop") capture.stop();
    else if (command === "key") capture.requestKey();
    else if (command === "tick") capture.pulse();
    else if (command === "high" || command === "low") capture.setQuality(command === "high");
  });
  win.document.addEventListener(
    CANVAS_SHOW,
    (event) => {
      const el = event.composedPath()[0];
      if (!(el instanceof win.HTMLCanvasElement || el instanceof win.HTMLVideoElement)) return;
      const detail = (event as CustomEvent).detail;
      if (detail === "key") capture.keyFor(el);
      else capture.show(el, detail === "show");
    },
    true,
  );
}

type Playing = {
  alpha: boolean;
  unpacker: Unpacker | null;
  decoder: VideoDecoder;
  codec: string;
  width: number;
  height: number;
  target: () => Source | null;
  buffer: HTMLCanvasElement | null;
  stream: MediaStream | null;
};

export class CanvasPlayer {
  readonly stats = { decoded: 0, errors: 0, lastError: "" };
  private playing = new Map<string, Playing>();
  private asked = new Map<string, number>();

  constructor(private needKey: (key: string) => void) {}

  play(key: string, message: CanvasMessage, target: () => Source | null): void {
    if (message.kind === "blocked") {
      this.stopOne(key);
      const el = target();
      if (el?.tagName === "CANVAS") drawBlocked(el as HTMLCanvasElement);
      return;
    }
    let entry = this.playing.get(key);
    if (message.codec && message.width && message.height) {
      const alpha = message.alpha ?? false;
      if (!entry || entry.codec !== message.codec || entry.width !== message.width || entry.height !== message.height || entry.alpha !== alpha || entry.decoder.state === "closed") {
        this.stopOne(key);
        entry = this.start(key, message.codec, message.width, message.height, target, alpha);
      }
    }
    if (!entry || entry.decoder.state !== "configured") {
      this.askForKey(key);
      return;
    }
    entry.target = target;
    if (!message.key && entry.decoder.decodeQueueSize > 8) return;
    entry.decoder.decode(new EncodedVideoChunk({ type: message.key ? "key" : "delta", timestamp: message.ts, data: base64ToBytes(message.data) }));
  }

  reset(): void {
    for (const key of [...this.playing.keys()]) this.stopOne(key);
  }

  private start(key: string, codec: string, width: number, height: number, target: () => Source | null, alpha: boolean): Playing {
    const entry: Playing = {
      alpha,
      unpacker: null,
      codec,
      width,
      height,
      target,
      buffer: null,
      stream: null,
      decoder: new VideoDecoder({
        output: (frame) => {
          const el = entry.target();
          let image: CanvasImageSource = frame;
          if (entry.alpha && el) {
            entry.unpacker ??= new Unpacker(el.ownerDocument, entry.width / 2, entry.height);
            image = entry.unpacker.unpack(frame) ?? frame;
          }
          if (el?.tagName === "CANVAS") {
            const canvas = el as HTMLCanvasElement;
            const context = canvas.getContext("2d");
            context?.clearRect(0, 0, canvas.width, canvas.height);
            context?.drawImage(image, 0, 0, canvas.width, canvas.height);
          } else if (el?.tagName === "VIDEO") {
            showOnVideo(entry, el as HTMLVideoElement, image);
          }
          this.stats.decoded++;
          frame.close();
        },
        error: (error) => {
          this.stats.errors++;
          this.stats.lastError = error.message.slice(0, 60);
          this.playing.delete(key);
          this.askForKey(key);
        },
      }),
    };
    entry.decoder.configure({ codec, codedWidth: width, codedHeight: height, optimizeForLatency: true });
    this.playing.set(key, entry);
    return entry;
  }

  private stopOne(key: string): void {
    const entry = this.playing.get(key);
    this.playing.delete(key);
    if (entry && entry.decoder.state !== "closed") entry.decoder.close();
  }

  private askForKey(key: string): void {
    const now = performance.now();
    if (now - (this.asked.get(key) ?? 0) < 500) return;
    this.asked.set(key, now);
    this.needKey(key);
  }
}

function showOnVideo(entry: Playing, video: HTMLVideoElement, frame: CanvasImageSource): void {
  const width = entry.alpha ? entry.width / 2 : entry.width;
  if (!entry.buffer) {
    entry.buffer = video.ownerDocument.createElement("canvas");
    entry.buffer.width = width;
    entry.buffer.height = entry.height;
  }
  const context = entry.buffer.getContext("2d");
  context?.clearRect(0, 0, width, entry.height);
  context?.drawImage(frame, 0, 0, width, entry.height);
  if (!entry.stream) entry.stream = entry.buffer.captureStream();
  if (video.srcObject !== entry.stream) {
    video.muted = true;
    video.srcObject = entry.stream;
    void video.play().catch(() => {});
  }
}

const UNPACK_VERTEX = `attribute vec2 p; varying vec2 uv; void main() { uv = vec2((p.x + 1.0) / 2.0, (1.0 - p.y) / 2.0); gl_Position = vec4(p, 0.0, 1.0); }`;
const UNPACK_FRAGMENT = `precision mediump float; varying vec2 uv; uniform sampler2D t; void main() { vec3 color = texture2D(t, vec2(uv.x * 0.5, uv.y)).rgb; float alpha = texture2D(t, vec2(0.5 + uv.x * 0.5, uv.y)).r; gl_FragColor = vec4(color * step(0.004, alpha), alpha); }`;

class Unpacker {
  readonly canvas: HTMLCanvasElement;
  private gl: WebGLRenderingContext | null;

  constructor(doc: Document, width: number, height: number) {
    this.canvas = doc.createElement("canvas");
    this.canvas.width = width;
    this.canvas.height = height;
    this.gl = this.canvas.getContext("webgl", { premultipliedAlpha: true, alpha: true });
    const gl = this.gl;
    if (!gl) return;
    const program = gl.createProgram()!;
    for (const [type, source] of [[gl.VERTEX_SHADER, UNPACK_VERTEX], [gl.FRAGMENT_SHADER, UNPACK_FRAGMENT]] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const position = gl.getAttribLocation(program, "p");
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  unpack(frame: VideoFrame): HTMLCanvasElement | null {
    const gl = this.gl;
    if (!gl) return null;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    return this.canvas;
  }
}

function drawBlocked(canvas: HTMLCanvasElement): void {
  const context = canvas.getContext("2d");
  if (!context) return;
  const { width, height } = canvas;
  context.fillStyle = "#f1f1f1";
  context.fillRect(0, 0, width, height);
  context.strokeStyle = "#dddddd";
  context.lineWidth = Math.max(2, width / 200);
  for (let x = -height; x < width; x += 24) {
    context.beginPath();
    context.moveTo(x, height);
    context.lineTo(x + height, 0);
    context.stroke();
  }
}
