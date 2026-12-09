import { describe, expect, it } from "vitest";
import { ChangeRecorder, Controller, Mirror, anchorFor } from "../src/index.ts";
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
});
