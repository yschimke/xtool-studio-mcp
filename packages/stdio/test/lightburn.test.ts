import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { convertLightBurn, planLightBurnJob, type LightBurnDesign } from "../src/lightburn.js";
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
const design = (): LightBurnDesign => ({
  speedUnit: "mm/min", distanceUnit: "mm", page: 1, pages: 1, svg: drawing(),
  layers: [{ index: 1, color: "#0000ff" }, { index: 2, color: "#ff0000" }],
  cuts: [cut(1, "scan"), cut(2, "cut", { speed: 1500, max_power: 30, min_power: 30, num_passes: 2 })],
  shapes: [{ id: 2, layer_index: 2, hidden: false }, { id: 3, layer_index: 1, hidden: false }]
});
const score = [{ layer: 2, kind: "score" as const }];

/** Convert the design after changing it. */
const changed = (change: (d: any) => void, lines = score) => () => { const d = design(); change(d); return convertLightBurn(d, lines); };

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

/** Answers like LightBurn's MCP server. */
async function fakeLightBurn(change: (tool: string, asked: number, answer: any) => void = () => {}, name = "lightburn-mcp") {
  const asked: string[] = [];
  const d = design();
  const answers: Record<string, unknown> = {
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
      change(params.name, asked.filter(tool => tool === params.name).length, answer);
      result = { content: [{ type: "text", text: JSON.stringify(answer) }] };
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { asked, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, stop: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }) };
}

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
    assert.match(result.notChecked, /Power Scale/);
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
