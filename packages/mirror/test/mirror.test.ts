import { describe, expect, it } from "vitest";
import { pair } from "./helpers.ts";

describe("snapshot", () => {
  it("copies structure and drops scripts and inline handlers", async () => {
    const { viewer, same } = await pair(
      `<html><body><h1 class="t" onclick="x()">Hi</h1><script>alert(1)</script><p>a<b>b</b></p></body></html>`,
    );
    expect(viewer.querySelector("script")).toBeNull();
    expect(viewer.querySelector("h1")!.getAttribute("onclick")).toBeNull();
    expect(viewer.querySelector("p")!.textContent).toBe("ab");
    expect(same()).toBe(true);
  });

  it("makes urls absolute and neutralizes javascript links", async () => {
    const { viewer } = await pair(
      `<html><head><base href="https://example.com/dir/"></head><body>
        <img src="a.png" srcset="b.png 2x, /c.png 3x"><a href="javascript:void(0)">x</a>
        <div style="background:url('bg.png')"></div><style>.x{background:url(i.png)}</style></body></html>`,
    );
    expect(viewer.querySelector("img")!.getAttribute("src")).toBe("https://example.com/dir/a.png");
    expect(viewer.querySelector("img")!.getAttribute("srcset")).toBe(
      "https://example.com/dir/b.png 2x, https://example.com/c.png 3x",
    );
    expect(viewer.querySelector("a")!.getAttribute("href")).toBe("#");
    expect(viewer.querySelector("div")!.getAttribute("style")).toContain("https://example.com/dir/bg.png");
    expect(viewer.querySelector("style")!.textContent).toContain("https://example.com/dir/i.png");
  });

  it("copies form values and masks private fields", async () => {
    const { host, viewer, sync } = await pair(
      `<html><body><input id="name"><input id="pw" type="password"><input id="c" type="checkbox"></body></html>`,
    );
    const name = host.getElementById("name") as HTMLInputElement;
    const pw = host.getElementById("pw") as HTMLInputElement;
    const box = host.getElementById("c") as HTMLInputElement;
    name.value = "Daphne";
    pw.value = "hunter2";
    box.checked = true;
    for (const el of [name, pw, box]) el.dispatchEvent(new Event("input", { bubbles: true }));
    sync();
    expect((viewer.getElementById("name") as HTMLInputElement).value).toBe("Daphne");
    expect((viewer.getElementById("pw") as HTMLInputElement).value).toBe("•••••••");
    expect((viewer.getElementById("c") as HTMLInputElement).checked).toBe(true);
  });
});

describe("change stream", () => {
  it("drops nodes that were added and removed before a flush", async () => {
    const { host, sync, same } = await pair(`<html><body><div id="r"></div></body></html>`);
    const r = host.getElementById("r")!;
    const temp = host.createElement("span");
    r.appendChild(temp);
    temp.remove();
    expect(sync()).toBeNull();
    expect(same()).toBe(true);
  });

  it("collapses repeated changes to one op each", async () => {
    const { host, recorder, mirror, same } = await pair(
      `<html><body><div id="r" class="a">text</div></body></html>`,
    );
    const r = host.getElementById("r")!;
    for (let i = 0; i < 50; i++) {
      r.className = `c${i}`;
      (r.firstChild as Text).data = `t${i}`;
    }
    const batch = recorder.flush()!;
    expect(batch.ops).toHaveLength(2);
    mirror.applyBatch(batch);
    expect(same()).toBe(true);
  });

  it("handles moves and inserts between existing siblings", async () => {
    const { host, sync, same } = await pair(
      `<html><body><ul id="l"><li>1</li><li>2</li><li>3</li></ul><div id="d"></div></body></html>`,
    );
    const list = host.getElementById("l")!;
    const [one, , three] = Array.from(list.children);
    list.insertBefore(three!, one!);
    const fresh = host.createElement("li");
    fresh.textContent = "new";
    list.insertBefore(fresh, one!);
    host.getElementById("d")!.appendChild(one!);
    sync();
    expect(same()).toBe(true);
  });

  it("reports a gap when a batch is skipped", async () => {
    const { host, recorder, mirror } = await pair(`<html><body><p id="p">a</p></body></html>`);
    host.getElementById("p")!.title = "x";
    recorder.flush();
    host.getElementById("p")!.title = "y";
    const second = recorder.flush()!;
    expect(mirror.applyBatch(second)).toBe(false);
  });
});
