import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { convertLightBurn, planLightBurnJob, readLightBurn, readPowerScales, type LightBurnDesign } from "../src/lightburn.js";
import { readLayers } from "../src/m2-design.js";
import { allLines, boxOf } from "../src/m2-job.js";

// What LightBurn 2.3.00 Beta 6 answered for a 20 mm square and a filled 10 mm circle, up and to the right of its middle.
const params = () => ({
  angle: 0, angle_per_pass: 0, auto_rotate: false, bi_directional: true, cross_hatch: false, flood_fill: false, interval: 0.1, kerf: 0,
  laser1_enabled: true, laser2_enabled: false, max_power: 60, min_power: 60, num_passes: 1, overscan: true, perforate: false, ramp_length: 0,
  scan_opt: "merge_all", speed: 14400, tabs_enabled: false, z_offset: 0, z_per_pass: 0,
  gantry: {
    cut_through_end: false, cut_through_start: false, dot_mode: false, enable_ppi: false, end_delay: 0, lead_in: false, lead_out: false,
    overcut: 0, run_blower: true, start_delay: 0
  }
});
const cut = (index: number, mode: string, changes: Record<string, unknown> = {}) => ({
  index, layer_index: index, kind: "normal", mode, name: "", enabled: true, hidden: false, priority: index, shape_count: 1, profile: "gantry",
  negative: false, pass_through: false, enable_cleanup: false, sub_layers: [], tabs: { enabled: false }, params: { ...params(), ...changes }
});
const circle = "M38,33C38,35.761425,35.761425,38,33,38C30.238577,38,28,35.761425,28,33C28,30.238577,30.238577,28,33,28C35.761425,28,38,30.238577,38,33z";
const drawing = (more = "") => `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<svg xmlns="http://www.w3.org/2000/svg" width="20.000mm" height="20.000mm" viewBox="20.000000 -40.000000 20.000000 20.000000">
  <rect transform="translate(30,-30)" style="stroke:#ff0000;stroke-width:0.050000mm;stroke-linecap:round;stroke-linejoin:round;fill:none" x="-10" y="-10" width="20" height="20"/>
  <path transform="matrix(1,0,0,-1,0,0)" style="stroke:none;fill:#0000ff;fill-rule:evenodd" d="${circle}"/>${more}
</svg>`;
const square = { x: 20, y: 20, width: 20, height: 20 };
const design = (): LightBurnDesign => ({
  speedUnit: "mm/min", distanceUnit: "mm", page: 1, pages: 1, svg: drawing(), scales: [100, 100], parts: [{ scale: 100, svg: drawing() }],
  layers: [{ index: 1, color: "#0000ff" }, { index: 2, color: "#ff0000" }],
  cuts: [cut(1, "scan"), cut(2, "cut", { speed: 1500, max_power: 30, min_power: 30, num_passes: 2 })],
  shapes: [
    { id: 2, layer_index: 2, hidden: false, type: "rect", bounds: square },
    { id: 3, layer_index: 1, hidden: false, type: "path", bounds: { x: 28, y: 28, width: 10, height: 10 } }
  ]
});
const score = [{ layer: 2, kind: "score" as const }];

/** Convert the design after changing it. */
const changed = (change: (d: any) => void, lines = score) => () => { 
  const d = design();
  change(d);
  if (d.parts.length === 1) d.parts[0]!.svg = d.svg;
  return convertLightBurn(d, lines);
};

test("carries over sizes, positions, power, speed and passes", async () => {
  const { layers, warnings } = convertLightBurn(design(), score);
  assert.deepEqual(warnings, []);
  assert.deepEqual(layers.map(({ kind, powerPercent, speedMmS, passes, lineSpacingMm }) => [kind, powerPercent, speedMmS, passes, lineSpacingMm]),
    [["engrave", 60, 240, 1, 0.1], ["score", 30, 25, 2, undefined]]);
  const { job } = await readLayers(layers);
  assert.deepEqual(boxOf(job[1]!.lines), { left: 0, top: 0, right: 20, bottom: 20 });
  // LightBurn measures up from the bottom, and the M2 down from the top.
  const box = boxOf(job[0]!.lines);
  for (const [got, want] of [[box.left, 8], [box.right, 18], [box.top, 2], [box.bottom, 12]] as const) assert.ok(Math.abs(got - want) < 0.1, `${got} ${want}`);
});

test("converts each speed unit, and refuses others", () => {
  for (const [unit, speed] of [["mm/s", 240], ["mm/sec", 240], ["mm/min", 14400], ["in/s", 240 / 25.4], ["in/min", 14400 / 25.4]] as const) {
    const { layers } = changed(d => { d.speedUnit = unit; d.cuts = [cut(1, "scan", { speed })]; }, [])();
    assert.equal(layers[0]!.speedMmS, 240, unit);
  }
  assert.throws(changed(d => { d.speedUnit = "furlongs"; }), /can't convert/);
  assert.throws(changed(d => { d.distanceUnit = "in"; }), /distances in in/);
});

test("asks whether a Line scores or cuts", () => {
  assert.throws(() => convertLightBurn(design()), /Ask the user[\s\S]*layer 02, #ff0000, 30% at 25 mm\/s, passes: 2/);
  assert.equal(convertLightBurn(design(), [{ layer: 2, kind: "cut" }]).layers[1]!.kind, "cut");
  assert.throws(() => convertLightBurn(design(), [...score, { layer: 1, kind: "cut" }]), /layer 1, which isn't a Line/);
  assert.throws(() => convertLightBurn(design(), [...score, { layer: 2, kind: "cut" }]), /more than once/);
});

test("stops for settings that can't carry over", () => {
  const line = (path: string, value: unknown, message: RegExp) => [(d: any) => {
    const keys = path.split(".");
    keys.slice(0, -1).reduce((o, k) => o[k], d.cuts[1])[keys[keys.length - 1]!] = value;
  }, message] as const;
  const fill = (key: string, value: unknown, message: RegExp) => [(d: any) => { d.cuts[0].params[key] = value; }, message] as const;
  for (const [change, message] of [
    line("params.kerf", 0.1, /Kerf/), line("params.perforate", true, /Perforation/), line("tabs.enabled", true, /Tabs/), line("params.z_offset", 1, /Z Offset/),
    line("params.gantry.lead_in", true, /Lead-in/), line("params.gantry.overcut", 1, /Overcut/), line("sub_layers", [{ enabled: true }], /sub-layers/),
    line("mode", "offset", /mode "offset"/), line("kind", "image", /photo/), line("profile", "galvo", /galvo/), line("hidden", true, /hidden/),
    line("params.max_power", 0, /power 0%/), line("params.speed", 60000, /speed 1000 mm/), line("params.num_passes", 1.5, /whole number/),
    line("params.kerf", undefined, /didn't say/), line("params.speed", undefined, /speed NaN/),
    fill("cross_hatch", true, /Cross-Hatch/), fill("angle", 45, /Scan Angle/), fill("scan_opt", "individual", /fill grouping/), fill("bi_directional", false, /one-way/),
    [(d: any) => { d.shapes[0].hidden = true; }, /hidden/] as const,
    [(d: any) => { d.svg = d.svg.replace("fill:none", "fill:none;display:none"); }, /hidden/] as const
  ]) assert.throws(changed(change), message);
  // Several at once are all listed.
  assert.throws(changed(d => { d.cuts[0].params.angle = 45; d.cuts[1].params.kerf = 1; }), /Scan Angle[\s\S]*Kerf/);
});

test("leaves out layers that LightBurn wouldn't burn, whatever they use", () => {
  const { layers } = changed(d => { d.cuts[1].enabled = false; d.cuts[1].params.kerf = 1; d.svg = d.svg.replace("fill:none", "fill:none;display:none"); }, [])();
  assert.deepEqual(layers.map(({ kind }) => kind), ["engrave"]);
  assert.equal(changed(d => { d.cuts[1].mode = "tool"; }, [])().layers.length, 1);
  assert.throws(changed(d => { for (const c of d.cuts) c.enabled = false; }), /Output turned on/);
});

test("warns about a lower Min Power, a changed order and other pages", () => {
  assert.match(changed(d => { d.cuts[1].params.min_power = 10; })().warnings.join(), /Min Power of 10%/);
  assert.match(changed(d => { d.cuts[1].priority = 0; })().warnings.join(), /another order/);
  assert.match(changed(d => { d.pages = 2; d.layers.push({ index: 3, color: "#00e000" }); d.cuts.push(cut(3, "cut", { kerf: 1 })); })().warnings.join(), /page 1 of 2/);
});

test("fills overlapping shapes as one, and refuses open ones", async () => {
  const square = (from: number, to: number) => `<path style="stroke:none;fill:#0000ff" d="M${from} -${to}L${to} -${to}L${to} -${from}L${from} -${from}z"/>`;
  const area = async (body: string) => {
    const svg = drawing().replace(/<path[^>]*>/, body);
    const { layers } = changed(d => { d.svg = svg; d.cuts.pop(); }, [])();
    return allLines((await readLayers(layers)).job).reduce((sum, [a, b]) => sum + Math.abs(b![0] - a![0]) * 0.1, 0);
  };
  assert.ok(Math.abs(await area(square(22, 32) + square(24, 28)) - 84) < 0.5, "the inner square is a hole");
  await assert.rejects(area('<path style="stroke:none;fill:#0000ff" d="M22 -32L32 -32L32 -22L22 -22"/>'), /closed outline/);
});

// As LightBurn 2.3.00 Beta 6 saves them. It leaves PowerScale out at 100%.
const project = (...shapes: string[]) => `<?xml version="1.0" encoding="UTF-8"?>\n<LightBurnProject AppVersion="2.3.00" FormatVersion="1">\n${shapes.join("\n")}\n<Notes ShowOnLoad="0" Notes=""/>\n</LightBurnProject>`;
const saved = (type: string, layer: number, more = "", inside = "") => `<Shape Type="${type}" CutIndex="${layer}"${more}><XForm>1 0 0 1 10 175</XForm>${inside}</Shape>`;

test("finds each shape's Power Scale in the saved project", () => {
  const live = design().shapes;
  const scales = (file: string, shapes = live, pages = 1) => readPowerScales(file, shapes, pages);
  assert.deepEqual(scales(project(saved("Rect", 2), saved("Path", 1))), [100, 100]);
  assert.deepEqual(scales(project(saved("Rect", 2, ' PowerScale="37.5"'), saved("Path", 1, ' PowerScale="0"'))), [37.5, 0]);
  const named = [{ ...live[0]!, name: 'a > "b" & é' }, live[1]!];
  assert.deepEqual(scales(project(saved("Rect", 2, ' PowerScale="50" Name="a > &quot;b&quot; &amp; &#xe9;"'), saved("Path", 1)), named), [50, 100]);
  // Nothing is turned down, so nothing has to match.
  assert.deepEqual(scales(project(saved("Rect", 2)), live, 2), [100, 100]);

  const half = ' PowerScale="50"';
  for (const file of [project(saved("Path", 1, half), saved("Rect", 2)), project(saved("Rect", 2, half)), project(saved("Rect", 2, half), saved("Path", 3)),
    project(saved("Rect", 2, half + ' Name="x"'), saved("Path", 1)), project(saved("Ellipse", 2, half), saved("Path", 1))]) assert.throws(() => scales(file), /isn't certain which/);
  assert.throws(() => scales(project(saved("Rect", 2, half), saved("Path", 1)), live, 2), /several pages/);
  assert.throws(() => scales(project(saved("Rect", 2, ' PowerScale="120"'), saved("Path", 1))), /120%/);
  assert.throws(() => scales(project(saved("Rect", 2)).replace("</Shape>", "")), /couldn't be read/);

  const group = [{ ...live[0]!, type: "group", layer_index: null, child_count: 2 }];
  const grouped = (first: string, second: string, own = "") => project(saved("Group", 0, own, `<Children>${saved("Rect", 2, first)}${saved("Path", 1, second)}</Children>`));
  assert.deepEqual(scales(grouped(half, half), group), [50]);
  assert.throws(() => scales(grouped(half, ""), group), /Ungroup it/);
  assert.throws(() => scales(grouped(half, half, half), group), /Ungroup it/);
});

test("gives each Power Scale its own power, and stops when it isn't certain", () => {
  const split = (d: any) => {
    d.scales = [100, 50];
    d.parts = [{ scale: 100, svg: drawing() }, { scale: 50, svg: drawing() }];
    d.shapes = [{ ...d.shapes[1], bounds: { x: 0, y: 0, width: 5, height: 5 } }, { ...d.shapes[1], id: 4 }];
    d.cuts = [cut(1, "scan", { min_power: 0 })];
  };
  assert.deepEqual(changed(split, [])().layers.map(({ powerPercent }) => powerPercent), [60, 30]);
  assert.throws(changed(d => { split(d); d.cuts[0].params.min_power = 60; }, []), /Set that layer's Min Power to 0/);
  assert.throws(changed(d => { split(d); d.cuts[0].params.min_power = undefined; }, []), /Set that layer's Min Power to 0/);
  assert.throws(changed(d => { split(d); d.parts[1].scale = 0; }, []), /power at 0% Power Scale 0%/);
  assert.throws(changed(d => { split(d); d.shapes[0].bounds = { x: 30, y: 30, width: 5, height: 5 }; }, []), /overlap/);
});

/** Answers like LightBurn's MCP server, with a project file saved next to it. */
async function fakeLightBurn(change: (tool: string, asked: number, answer: any) => void = () => {}, name = "lightburn-mcp", file = project(saved("Rect", 2), saved("Path", 1))) {
  const dir = await mkdtemp(join(tmpdir(), "lightburn-app-"));
  const filename = join(dir, "design.lbrn2");
  await writeFile(filename, file);
  const asked: string[] = [];
  const d = design();
  const answers: Record<string, unknown> = {
    get_project: { filename, modified: false },
    get_units: { units: d.speedUnit, distance_units: d.distanceUnit }, get_layers: { layers: d.layers }, get_cuts: { cuts: d.cuts },
    get_shapes: { shapes: d.shapes, total: 2, page: 1, page_count: 1 }, export_shapes: { svg: d.svg }
  };
  const server = createServer(async (request, response) => {
    if (request.method !== "POST") return void response.writeHead(405).end();
    let body = "";
    for await (const part of request) body += part;
    const { id, method, params } = JSON.parse(body);
    if (id === undefined) return void response.writeHead(202).end();
    let result: unknown = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name, version: "2.3.00" } };
    if (method === "tools/call") {
      asked.push(params.name);
      const answer = structuredClone(answers[params.name]);
      // LightBurn crops the drawing to the shapes it was asked for.
      if (params.name === "export_shapes" && params.arguments.ids.join() === "2") answer.svg = drawing().replace(/\n  <path[^>]*>/, "");
      if (params.name === "export_shapes" && params.arguments.ids.join() === "3") {
        answer.svg = drawing().replace(/\n  <rect[^>]*>/, "").replace(/width="20.*?viewBox="[^"]*"/, 'width="10.000mm" height="10.000mm" viewBox="28.000000 -38.000000 10.000000 10.000000"');
      }
      change(params.name, asked.filter(tool => tool === params.name).length, answer);
      result = { content: [{ type: "text", text: JSON.stringify(answer) }] };
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { asked, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, stop: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }).then(() => rm(dir, { recursive: true, force: true })) };
}

test("keeps every shape's place when strengths are drawn separately", async () => {
  const start = (file: string, change?: Parameters<typeof fakeLightBurn>[0]) => fakeLightBurn((tool, asked, answer) => {
    if (tool === "get_cuts") for (const { params } of answer.cuts) params.min_power = 0;
    change?.(tool, asked, answer);
  }, undefined, file);
  const file = project(saved("Rect", 2), saved("Path", 1, ' PowerScale="50"'));
  const app = await start(file);
  const lost = await start(file, (tool, asked, answer) => { if (tool === "export_shapes" && asked === 3) answer.svg = answer.svg.replace(/<path[^>]*>/, ""); });
  const unsaved = await start(file, (tool, _, answer) => { if (tool === "get_project") answer.modified = true; });
  const never = await start(file, (tool, _, answer) => { if (tool === "get_project") answer.filename = ""; });
  try {
    const { job } = await readLayers(convertLightBurn(await readLightBurn(app.url), score).layers);
    assert.deepEqual(job.map(({ kind, settings }) => [kind, settings.powerPercent]), [["engrave", 30], ["score", 30]]);
    const box = boxOf(job[0]!.lines);
    for (const [got, want] of [[box.left, 8], [box.right, 18], [box.top, 2], [box.bottom, 12]] as const) assert.ok(Math.abs(got - want) < 0.1, `${got} ${want}`);
    await assert.rejects(readLightBurn(lost.url), /drew shapes differently/);
    await assert.rejects(readLightBurn(unsaved.url), /Save the project/);
    await assert.rejects(readLightBurn(never.url), /Save the project/);
  } finally {
    await Promise.all([app, lost, unsaved, never].map(({ stop }) => stop()));
  }
});

test("plans a job from LightBurn, only reading from it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lightburn-test-"));
  const options = { storePath: join(dir, "store", "m2.json") };
  const material = { name: "plywood", thicknessMm: 3, widthMm: 200, heightMm: 200, leftMm: 20, topMm: 20 };
  const plan = (file: string, url: string, lineLayers = score) =>
    planLightBurnJob({ name: "test", previewPath: join(dir, file), leftMm: 25, topMm: 25, material, lineLayers }, options, url);
  const running: { stop: () => Promise<unknown> }[] = [];
  const start = async (...args: Parameters<typeof fakeLightBurn>) => { const app = await fakeLightBurn(...args); running.push(app); return app; };
  try {
    const app = await start();
    const result = await plan("a.svg", app.url);
    assert.deepEqual(result.placementMm, { left: 25, top: 25, right: 45, bottom: 45 });
    assert.deepEqual(result.steps.map(({ kind }) => kind), ["engrave", "score"]);
    assert.ok(app.asked.every(tool => tool.startsWith("get_") || tool === "export_shapes"));
    assert.equal((await plan("b.svg", app.url, [{ layer: 2, kind: "cut" as "score" }])).needsBasePlatePad, true);

    const refused = async (message: RegExp, ...args: Parameters<typeof fakeLightBurn>) => assert.rejects(plan("refused.svg", (await start(...args)).url), message);
    await refused(/changed in LightBurn/, (tool, asked, answer) => { if (tool === "get_cuts" && asked === 2) answer.cuts[0].params.max_power = 90; });
    await refused(/matches none/, (tool, _, answer) => { if (tool === "export_shapes") answer.svg = drawing('<path style="fill:none;stroke:#123456" d="M21 -39L22 -39"/>'); });
    await refused(/inside a group is hidden/, (tool, asked, answer) => {
      if (tool === "get_shapes") { answer.shapes[0].child_count = 1; if (asked === 2) answer.shapes[0].children = [{ hidden: true }]; }
    });
    await refused(/Another program/, undefined, "something-else");
    const gone = await start();
    await gone.stop();
    await assert.rejects(plan("refused.svg", gone.url), /Can't reach LightBurn/);
    assert.deepEqual((await readdir(dir)).filter(file => file.endsWith(".svg")).sort(), ["a.svg", "b.svg"]);
  } finally {
    await Promise.all(running.map(app => app.stop().catch(() => {})));
    await rm(dir, { recursive: true, force: true });
  }
});
