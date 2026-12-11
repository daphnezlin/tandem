import { describe, expect, it } from "vitest";
import { EditorView } from "@codemirror/view";
import { ChangeRecorder, Controller, Mirror, anchorFor, caretOf, placeCaret, selectedRange } from "../src/index.ts";
import { frame } from "./helpers.ts";

async function setup(html: string) {
  const host = await frame(html);
  const recorder = new ChangeRecorder(host, { schedule: () => {} });
  const viewer = await frame("<html><body></body></html>", true);
  const mirror = new Mirror(viewer);
  mirror.applySnapshot(recorder.start());
  const controller = new Controller(recorder.registry);
  const idOn = (selector: string) => mirror.idFor(viewer.querySelector(selector)!)!;
  return { host, viewer, recorder, mirror, controller, idOn };
}

describe("controller", () => {
  it("replays a click with the full event sequence at the same relative spot", async () => {
    const { host, controller, idOn } = await setup(`<html><body><button id="b" style="width:200px;height:40px">go</button></body></html>`);
    const seen: string[] = [];
    const button = host.getElementById("b")!;
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      button.addEventListener(type, (event) => seen.push(`${type}:${Math.round((event as MouseEvent).offsetX)}`));
    }
    expect(controller.apply("guest", { kind: "click", id: idOn("#b"), fx: 0.25, fy: 0.5 })).toBe(true);
    expect(seen.map((entry) => entry.split(":")[0])).toEqual(["pointerdown", "mousedown", "pointerup", "mouseup", "click"]);
    expect(Number(seen[4]!.split(":")[1])).toBeCloseTo(50, -1);
  });

  it("runs default actions like toggling a checkbox", async () => {
    const { host, controller, idOn } = await setup(`<html><body><input type="checkbox" id="c"></body></html>`);
    controller.apply("guest", { kind: "click", id: idOn("#c"), fx: 0.5, fy: 0.5 });
    expect((host.getElementById("c") as HTMLInputElement).checked).toBe(true);
  });

  it("types into fields in a way frameworks notice, and submits on Enter", async () => {
    const { host, controller, idOn } = await setup(`<html><body><form id="f"><input id="q"></form></body></html>`);
    const input = host.getElementById("q") as HTMLInputElement;
    const values: string[] = [];
    input.addEventListener("input", () => values.push(input.value));
    let submitted = "";
    host.getElementById("f")!.addEventListener("submit", (event) => {
      event.preventDefault();
      submitted = input.value;
    });
    controller.apply("guest", { kind: "input", id: idOn("#q"), value: "ta" });
    controller.apply("guest", { kind: "input", id: idOn("#q"), value: "tandem" });
    controller.apply("guest", { kind: "key", id: idOn("#q"), key: "Enter" });
    expect(values).toEqual(["ta", "tandem"]);
    expect(submitted).toBe("tandem");
  });

  it("refuses to type into password fields", async () => {
    const { host, controller, idOn } = await setup(`<html><body><input type="password" id="p"></body></html>`);
    expect(controller.apply("guest", { kind: "input", id: idOn("#p"), value: "hunter2" })).toBe(false);
    expect((host.getElementById("p") as HTMLInputElement).value).toBe("");
  });

  it("changes selects and fires change", async () => {
    const { host, controller, idOn } = await setup(`<html><body><select id="s"><option>a</option><option>b</option></select></body></html>`);
    let changed = false;
    host.getElementById("s")!.addEventListener("change", () => (changed = true));
    controller.apply("guest", { kind: "select", id: idOn("#s"), index: 1 });
    expect((host.getElementById("s") as HTMLSelectElement).value).toBe("b");
    expect(changed).toBe(true);
  });

  it("sends enter and leave events as the pointer moves between elements", async () => {
    const { host, controller, idOn } = await setup(`<html><body><div id="m">menu</div><div id="o">other</div></body></html>`);
    const log: string[] = [];
    for (const id of ["m", "o"]) {
      for (const type of ["mouseenter", "mouseleave"]) host.getElementById(id)!.addEventListener(type, () => log.push(`${type} ${id}`));
    }
    controller.apply("guest", { kind: "hover", id: idOn("#m"), fx: 0.5, fy: 0.5 });
    controller.apply("guest", { kind: "hover", id: idOn("#m"), fx: 0.6, fy: 0.5 });
    controller.apply("guest", { kind: "hover", id: idOn("#o"), fx: 0.5, fy: 0.5 });
    expect(log).toEqual(["mouseenter m", "mouseleave m", "mouseenter o"]);
  });

  it("anchors a point to the nearest mirrored element", async () => {
    const { viewer, mirror, idOn } = await setup(`<html><body><p id="p" style="width:100px">hello <b>world</b></p></body></html>`);
    const bold = viewer.querySelector("b")!;
    const rect = bold.getBoundingClientRect();
    const anchor = anchorFor(bold.firstChild!, rect.left + rect.width / 2, rect.top + rect.height / 2, (node) => mirror.idFor(node))!;
    expect(anchor.id).toBe(mirror.idFor(bold.firstChild!));
    expect(idOn("#p")).toBeGreaterThan(0);
  });

  it("does not mirror the tandem overlay", async () => {
    const { host, recorder, viewer, mirror } = await setup(`<html><body><p>x</p></body></html>`);
    const overlay = host.createElement("tandem-overlay");
    host.documentElement.append(overlay);
    overlay.attachShadow({ mode: "open" }).innerHTML = "<div>cursor</div>";
    const batch = recorder.flush();
    if (batch) mirror.applyBatch(batch);
    expect(viewer.querySelector("tandem-overlay")).toBeNull();
  });

  it("edits contenteditable text at the viewer's selection", async () => {
    const { host, controller, idOn, viewer, mirror } = await setup(`<html><body><div id="e" contenteditable="true"><p id="a">hello world</p></div></body></html>`);
    const text = mirror.idFor(viewer.querySelector("#a")!.firstChild!)!;
    const edit = (inputType: string, start: number, end: number, data?: string) =>
      controller.apply("guest", { kind: "edit", id: idOn("#e"), inputType, data, start: { id: text, offset: start }, end: { id: text, offset: end } });
    expect(edit("insertText", 5, 5, ",")).toBe(true);
    expect(host.getElementById("a")!.textContent).toBe("hello, world");
    expect(edit("deleteContentBackward", 0, 1)).toBe(true);
    expect(host.getElementById("a")!.textContent).toBe("ello, world");
    expect(edit("insertText", 0, 4, "j")).toBe(true);
    expect(host.getElementById("a")!.textContent).toBe("j, world");
  });

  it("refuses edits outside an editable area and unknown kinds of input", async () => {
    const { controller, idOn, viewer, mirror } = await setup(`<html><body><p id="p">plain</p><div id="e" contenteditable="true">x</div></body></html>`);
    const plain = mirror.idFor(viewer.querySelector("#p")!.firstChild!)!;
    const inside = mirror.idFor(viewer.querySelector("#e")!.firstChild!)!;
    const point = (id: number) => ({ id, offset: 0 });
    expect(controller.apply("guest", { kind: "edit", id: idOn("#p"), inputType: "insertText", data: "a", start: point(plain), end: point(plain) })).toBe(false);
    expect(controller.apply("guest", { kind: "edit", id: idOn("#e"), inputType: "insertText", data: "a", start: point(plain), end: point(plain) })).toBe(false);
    expect(controller.apply("guest", { kind: "edit", id: idOn("#e"), inputType: "historyUndo", start: point(inside), end: point(inside) })).toBe(false);
  });

  it("types into a real CodeMirror editor and reports where the caret ended up", async () => {
    const { host, recorder, viewer, mirror, controller } = await setup(`<html><body><div id="mount"></div></body></html>`);
    const view = new EditorView({ doc: "one\ntwo", parent: host.getElementById("mount")!, root: host });
    await new Promise((done) => setTimeout(done, 50));
    const sync = () => {
      const batch = recorder.flush();
      if (batch) mirror.applyBatch(batch);
    };
    sync();
    const lines = [...viewer.querySelectorAll(".cm-line")];
    const content = mirror.idFor(viewer.querySelector(".cm-content")!)!;
    const second = mirror.idFor(lines[1]!.firstChild!)!;
    const edit = (inputType: string, offset: number, data?: string) =>
      controller.apply("guest", { kind: "edit", id: content, inputType, data, start: { id: second, offset }, end: { id: second, offset } });
    expect(edit("insertText", 0, "x")).toBe(true);
    await new Promise((done) => setTimeout(done, 50));
    expect(view.state.doc.toString()).toBe("one\nxtwo");
    sync();
    const caret = caretOf(selectedRange(view.contentDOM), (node) => recorder.registry.get(node))!;
    expect(caret).not.toBeNull();
    expect(placeCaret(viewer.getSelection(), caret, (id) => mirror.nodeOf(id))).toBe(true);
    const selection = viewer.getSelection()!;
    expect(selection.anchorNode!.textContent!.slice(0, selection.anchorOffset)).toBe("x");

    const typed = mirror.idFor(viewer.querySelectorAll(".cm-line")[1]!.firstChild!)!;
    controller.apply("guest", { kind: "edit", id: content, inputType: "insertParagraph", start: { id: typed, offset: 1 }, end: { id: typed, offset: 1 } });
    await new Promise((done) => setTimeout(done, 50));
    expect(view.state.doc.toString()).toBe("one\nx\ntwo");
    sync();
    const [, middle, last] = [...viewer.querySelectorAll(".cm-line")].map((line) => mirror.idFor(line.firstChild!)!);
    controller.apply("guest", { kind: "edit", id: content, inputType: "deleteContentBackward", start: { id: middle!, offset: 1 }, end: { id: last!, offset: 0 } });
    await new Promise((done) => setTimeout(done, 50));
    expect(view.state.doc.toString()).toBe("one\nxtwo");
    view.destroy();
  });
});
