/** Reads the design open in LightBurn on this computer, through its own MCP server. It only reads, and never talks to the laser. */
import { readFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { M2Options } from "./m2-direct.js";
import { readLayers, type Layer } from "./m2-design.js";
import { savePlan, type Placement } from "./m2-send.js";

const address = "http://127.0.0.1:19520/mcp";
const unhide = "Show it, or turn off its layer's Output, so it's clear whether it should burn.";

type Fields = Record<string, unknown>;
type LightBurnLayer = { index: number; color: string };
type Cut = Fields & { index: number; layer_index: number; kind: string; mode?: string; name?: string; enabled: boolean; hidden: boolean; priority: number; shape_count: number; params: Fields };
type LightBurnShape = {
  layer_index: number | null; hidden: boolean; id: number; type: string; name?: string; child_count?: number;
  bounds: { x: number; y: number; width: number; height: number };
};
export type LightBurnDesign = {
  speedUnit: string; distanceUnit: string; layers: LightBurnLayer[]; cuts: Cut[]; shapes: LightBurnShape[]; svg: string; page: number; pages: number;
  /** Each shape's Power Scale, in the same order as `shapes`. */
  scales: number[];
  /** The drawing split by Power Scale. */
  parts: { scale: number; svg: string }[];
};
export type LineKind = { layer: number; kind: "score" | "cut" };

type SavedShape = { type: string; layer: number; name: string; scale?: number; children: SavedShape[] };
const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** The shapes in a saved LightBurn project, in order. Power Scale is left out of the file at 100%. */
function savedShapes(file: string): SavedShape[] {
  const root: SavedShape = { type: "", layer: 0, name: "", children: [] };
  const open = [root];
  for (const [, end, attributes, empty] of file.matchAll(/<(\/?)Shape\b((?:\s+[\w:]+="[^"]*")*)\s*(\/?)>/g)) {
    if (end) { open.pop(); continue; }
    const read = Object.fromEntries([...attributes!.matchAll(/([\w:]+)="([^"]*)"/g)].map(([, key, value]) => [key, value!]));
    const name = (read.Name ?? "").replace(/&(?:#(x?)([\da-f]+)|(\w+));/gi, (_: string, hex: string, code: string, word?: string) => word ? entities[word] ?? "" : String.fromCodePoint(parseInt(code, hex ? 16 : 10)));
    const shape: SavedShape = { type: read.Type ?? "", layer: Number(read.CutIndex), name, children: [] };
    if (read.PowerScale !== undefined) shape.scale = Number(read.PowerScale);
    open.at(-1)?.children.push(shape);
    if (!empty) open.push(shape);
  }
  if (open.length !== 1 || open[0] !== root) throw new Error("The saved LightBurn project couldn't be read.");
  return root.children;
}

/** Each shape's Power Scale. LightBurn's MCP server leaves it out, so it comes from the saved project, which must match what is open. */
export function readPowerScales(file: string, shapes: LightBurnShape[], pages: number): number[] {
  const saved = savedShapes(file);
  const all = (shape: SavedShape): SavedShape[] => [shape, ...shape.children.flatMap(all)];
  if (saved.flatMap(all).every(({ scale }) => scale === undefined || scale === 100)) return shapes.map(() => 100);
  if (pages > 1) throw new Error("A shape has a Power Scale below 100%, and the project has several pages, so it isn't certain which shape that is. Save this page as its own project.");
  const same = (a: SavedShape, b: LightBurnShape) => a.name === (b.name ?? "") && a.children.length === (b.child_count ?? 0) &&
    (b.type === "group" || a.layer === b.layer_index) &&
    (!["group", "rect", "ellipse", "path"].includes(b.type) || a.type.toLowerCase() === b.type);
  if (saved.length !== shapes.length || !saved.every((shape, i) => same(shape, shapes[i]!))) {
    throw new Error("A shape has a Power Scale below 100%, but the saved project doesn't match what is open in LightBurn, so it isn't certain which shape that is. Save the project and try again.");
  }
  return saved.map(shape => {
    const scales = new Set(all(shape).filter(({ children }) => !children.length).map(({ scale = 100 }) => scale));
    const [scale] = scales;
    if (scales.size > 1 || (shape.children.length && all(shape).some(({ children, scale = 100 }) => children.length && scale !== 100))) {
      throw new Error("A group in LightBurn has shapes with different Power Scales. Ungroup it and save the project, so each one gets its own power.");
    }
    if (!(scale! >= 0 && scale! <= 100)) throw new Error(`A shape has a Power Scale of ${scale}%, which this can't use.`);
    return scale!;
  });
}

const drawnShapes = (svg: string) => [...svg.matchAll(/<(?!svg\b)\w[^>]*>/g)].map(([tag]) => tag);
const page = /\bwidth="[^"]*"\s+height="[^"]*"\s+viewBox="[^"]*"/;

/** Read everything on the page shown in LightBurn. */
export async function readLightBurn(url = address): Promise<LightBurnDesign> {
  const client = new Client({ name: "xtool-studio-mcp", version: "0.1.0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  } catch {
    throw new Error("Can't reach LightBurn. Open the design in LightBurn 2.3 or later on this computer, and turn on Allow AI Assistants (MCP) under Settings > Extensions.");
  }
  try {
    if (client.getServerVersion()?.name !== "lightburn-mcp") throw new Error("Another program is answering at LightBurn's address.");
    const ask = async <T>(name: string, args: Fields = {}): Promise<T> => {
      const { isError, content } = await client.callTool({ name, arguments: args });
      const text = (content as { type: string; text?: string }[]).find(({ type }) => type === "text")?.text ?? "";
      if (isError) throw new Error(`LightBurn couldn't answer ${name}: ${text.slice(0, 300)}`);
      return JSON.parse(text) as T;
    };
    const project = async () => {
      const { filename, modified } = await ask<{ filename?: string; modified: boolean }>("get_project");
      const file = filename && !modified ? await readFile(filename, "utf8").catch(() => "") : "";
      if (!file.includes("<LightBurnProject")) throw new Error("Save the project in LightBurn first. A shape's own Power Scale can only be read from the saved file.");
      return { file };
    };
    const settings = async () => ({
      ...await project(),
      units: await ask<{ units: string; distance_units: string }>("get_units"),
      layers: (await ask<{ layers: LightBurnLayer[] }>("get_layers")).layers,
      cuts: (await ask<{ cuts: Cut[] }>("get_cuts", { detail: "full" })).cuts
    });
    const listShapes = async () => {
      const shapes: LightBurnShape[] = [];
      for (;;) {
        const part = await ask<{ shapes: LightBurnShape[]; total: number; page: number; page_count: number }>("get_shapes", { offset: shapes.length, limit: 1000 });
        shapes.push(...part.shapes);
        if (shapes.length >= part.total || !part.shapes.length) return { shapes, page: part.page, pages: part.page_count };
      }
    };
    const before = { ...await settings(), ...await listShapes() };
    if (!before.shapes.length) throw new Error("There is nothing on the page shown in LightBurn.");
    for (const group of before.shapes.filter(({ child_count }) => child_count)) {
      const inside = JSON.stringify(await ask("get_shapes", { id: group.id }));
      if (inside.includes('"hidden":true')) throw new Error(`A shape inside a group is hidden in LightBurn. ${unhide}`);
    }
    const scales = readPowerScales(before.file, before.shapes, before.pages);
    const draw = async (shapes: LightBurnShape[]) => (await ask<{ svg: string }>("export_shapes", { ids: shapes.map(({ id }) => id) })).svg;
    const svg = await draw(before.shapes);
    const parts = [{ scale: scales[0]!, svg }];
    if (new Set(scales).size > 1) {
      parts.pop();
      // LightBurn crops each drawing to its shapes, so give them all the same page to keep their positions.
      const whole = page.exec(svg)?.[0];
      for (const scale of [...new Set(scales)].sort((a, b) => b - a)) {
        const part = await draw(before.shapes.filter((_, i) => scales[i] === scale));
        if (!whole || !page.test(part)) throw new Error("LightBurn's drawing has no size, so its shapes can't be lined up.");
        parts.push({ scale, svg: part.replace(page, () => whole) });
      }
      if (parts.flatMap(part => drawnShapes(part.svg)).sort().join() !== drawnShapes(svg).sort().join()) throw new Error("LightBurn drew shapes differently when they were split by Power Scale. Put each strength on its own layer instead.");
    }
    // Lines from one moment with settings from another could burn at the wrong power.
    if (JSON.stringify({ ...await settings(), ...await listShapes() }) !== JSON.stringify(before)) throw new Error("The design changed in LightBurn while it was being read. Try again.");
    const { units, file: _, ...design } = before;
    return { ...design, svg, scales, parts, speedUnit: units.units, distanceUnit: units.distance_units };
  } finally {
    await client.close().catch(() => {});
  }
}

const mmPerSecond: Record<string, number> = { "mm/s": 1, "mm/sec": 1, "mm/min": 1 / 60, "in/s": 25.4, "in/sec": 25.4, "in/min": 25.4 / 60 };

/** Settings the M2 job can't follow, with the only value that is safe to drop. */
type Rule = [path: string, neutral: unknown, name: string];
const always: Rule[] = [
  ["negative", false, "Negative"], ["pass_through", false, "Pass-Through"], ["enable_cleanup", false, "a cleanup pass"],
  ["params.z_offset", 0, "Z Offset"], ["params.z_per_pass", 0, "Z step per pass"],
  ["params.laser1_enabled", true, "laser 1 turned off"], ["params.laser2_enabled", false, "a second laser"]
];
const forLines: Rule[] = [
  ["params.kerf", 0, "Kerf Offset"], ["params.perforate", false, "Perforation"], ["params.tabs_enabled", false, "Tabs"], ["tabs.enabled", false, "Tabs"],
  ["params.gantry.dot_mode", false, "Dot Mode"], ["params.gantry.lead_in", false, "Lead-in"], ["params.gantry.lead_out", false, "Lead-out"],
  ["params.gantry.overcut", 0, "Overcut"], ["params.gantry.cut_through_start", false, "Cut Through start"], ["params.gantry.cut_through_end", false, "Cut Through end"],
  ["params.gantry.enable_ppi", false, "PPI"], ["params.gantry.start_delay", 0, "a start pause"], ["params.gantry.end_delay", 0, "an end pause"]
];
const forFills: Rule[] = [
  ["params.angle", 0, "Scan Angle"], ["params.angle_per_pass", 0, "Angle Increment"], ["params.auto_rotate", false, "Auto-Rotate"], ["params.cross_hatch", false, "Cross-Hatch"],
  ["params.flood_fill", false, "Flood Fill"], ["params.bi_directional", true, "one-way fill"], ["params.ramp_length", 0, "Ramp Length"],
  ["params.scan_opt", "merge_all", "a fill grouping other than Fill all shapes at once"], ["params.gantry.enable_ppi", false, "PPI"], ["params.gantry.dot_mode", false, "Dot Mode"]
];

const at = (cut: Cut, path: string) => path.split(".").reduce<unknown>((value, key) => (value as Fields | undefined)?.[key], cut);

/** Turn a LightBurn design into steps for the M2. Refuses anything that would come out differently. */
export function convertLightBurn(design: LightBurnDesign, lines: LineKind[] = []): { layers: Layer[]; warnings: string[] } {
  const { cuts, svg, shapes, scales } = design;
  const warnings: string[] = [];
  const stops: string[] = [];
  const perSecond = mmPerSecond[design.speedUnit];
  if (!perSecond) throw new Error(`LightBurn shows speeds in ${design.speedUnit}, which this can't convert. Choose mm/s or mm/min in its settings.`);

  const colors = new Map(design.layers.map(({ index, color }) => [index, color.toLowerCase()]));
  const drawn = svg.toLowerCase();
  // A layer counts shapes on every page, and the drawing has only one page.
  const used = cuts.filter(({ enabled, kind, mode, shape_count, layer_index }) => enabled && mode !== "tool" && shape_count > 0 &&
    (design.pages === 1 || kind !== "normal" || drawn.includes(colors.get(layer_index) ?? ""))).sort((a, b) => a.priority - b.priority);
  if (!used.length) throw new Error("No layer on this page of LightBurn has its Output turned on.");
  const label = ({ layer_index, name }: Cut) => `layer ${String(layer_index).padStart(2, "0")}${name ? ` (${name})` : ""}`;
  const burning = new Set(used.map(({ layer_index }) => layer_index));

  const hiddenColors = [...svg.matchAll(/<[^>]*display:\s*none[^>]*>/g)].flatMap(([tag]) => [...tag.matchAll(/(?:fill|stroke):\s*(#[\da-f]{6})/gi)].map(([, color]) => color!.toLowerCase()));
  if (design.shapes.some(({ hidden, layer_index }) => hidden && (layer_index === null || burning.has(layer_index))) ||
    [...burning].some(index => hiddenColors.includes(colors.get(index)!))) stops.push(`A shape is hidden. ${unhide}`);

  const unclear: string[] = [];
  const layers = used.flatMap((cut): Layer[] => {
    const name = label(cut);
    const { mode, params } = cut;
    if (cut.hidden) stops.push(`${name} is hidden. ${unhide}`);
    if (cut.kind !== "normal") { stops.push(`${name} has a photo. Plan photos with m2_plan_job instead, or turn off that layer's Output.`); return []; }
    if (mode !== "cut" && mode !== "scan") { stops.push(`${name} uses the mode "${mode}". Only Line and Fill carry over.`); return []; }
    if (cut.profile === "galvo") { stops.push(`${name} is set up for a galvo laser.`); return []; }
    const color = colors.get(cut.layer_index);
    if (!color) { stops.push(`${name} has no color to find its shapes by.`); return []; }
    if ((cut.sub_layers as Fields[] | undefined)?.some(({ enabled }) => enabled)) stops.push(`${name} has sub-layers.`);
    if (cut.global_passes !== undefined && cut.global_passes !== 1) stops.push(`${name} repeats with Global Passes.`);
    for (const [path, neutral, setting] of [...always, ...(mode === "cut" ? forLines : forFills)]) {
      // LightBurn leaves this block out until a laser is set up, when its settings don't exist.
      if (path.startsWith("params.gantry.") && cut.profile === "unknown") continue;
      const value = at(cut, path);
      if (value === undefined) stops.push(`LightBurn didn't say whether ${name} uses ${setting}.`);
      else if (value !== neutral) stops.push(`${name} uses ${setting}.`);
    }
    const within = (value: unknown, setting: string, unit: string, low: number, high: number) => {
      const number = typeof value === "number" ? Number(value.toFixed(4)) : NaN;
      if (!(number >= low && number <= high)) stops.push(`${name} has ${setting} ${number}${unit}. The M2 tools take ${low} to ${high}${unit}.`);
      return number;
    };
    const settings = {
      powerPercent: within(params.max_power, "power", "%", 1, 100),
      speedMmS: within(Number(params.speed) * perSecond, "speed", " mm/s", 2, 400),
      passes: within(params.num_passes, "passes", "", 1, 10)
    };
    if (!Number.isInteger(settings.passes)) stops.push(`${name} doesn't have a whole number of passes.`);
    if ((at(cut, "params.gantry.run_blower") ?? true) === false) warnings.push(`${name} has Air Assist off in LightBurn. Jobs sent this way don't change the air for each layer.`);
    // Every strength on this layer becomes its own step.
    const parts = design.parts.filter(part => part.svg.toLowerCase().includes(color));
    const steps = (step: Omit<Layer, "powerPercent" | "svg">): Layer[] => parts.map(part => ({
      ...step, svg: part.svg,
      powerPercent: part.scale === 100 ? settings.powerPercent : within(Number(params.max_power) * part.scale / 100, `power at ${part.scale}% Power Scale`, "%", 1, 100)
    }));
    if (parts.some(({ scale }) => scale !== 100) && params.min_power !== 0) {
      stops.push(`${name} has a shape with its own Power Scale, and a Min Power of ${params.min_power}%. LightBurn scales between Min Power and Max Power, so 50% wouldn't be half power. Set that layer's Min Power to 0 and save the project. If LightBurn doesn't show Min Power, its update_cut tool can set it, if the user agrees.`);
    }
    if (mode === "scan") {
      const filled = shapes.flatMap(({ bounds, layer_index, child_count }, i) => layer_index === cut.layer_index || child_count ? [{ ...bounds, scale: scales[i] }] : []);
      if (parts.length > 1 && filled.some((a, i) => filled.slice(i + 1).some(b => a.scale !== b.scale &&
        a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height))) {
        stops.push(`${name} fills shapes that overlap and have different Power Scales, so it isn't certain how strong the overlap should be. Move them apart, or give them the same Power Scale.`);
      }
      // LightBurn's guide doesn't say which unit the interval is in when distances are shown in inches.
      if (design.distanceUnit !== "mm") stops.push(`LightBurn shows distances in ${design.distanceUnit}. Choose millimeters in its settings, so that ${name}'s line interval is certain.`);
      return steps({ kind: "engrave", ...settings, color, fillTogether: true, lineSpacingMm: within(params.interval, "line interval", " mm", 0.05, 1) });
    }
    if (typeof params.min_power === "number" && params.min_power < settings.powerPercent) {
      warnings.push(`${name} has a Min Power of ${params.min_power}%. This job doesn't slow the power down in corners: each shape gets one power all the way round.`);
    }
    const chosen = lines.filter(({ layer }) => layer === cut.layer_index);
    if (chosen.length > 1) stops.push(`${name} is listed more than once in lineLayers.`);
    if (!chosen[0]) unclear.push(`${name}, ${color}, ${settings.powerPercent}% at ${settings.speedMmS} mm/s, passes: ${settings.passes}`);
    return steps({ kind: chosen[0]?.kind ?? "score", ...settings, color });
  });
  for (const { layer } of lines) {
    if (!used.some(cut => cut.layer_index === layer && cut.mode === "cut")) stops.push(`lineLayers lists layer ${layer}, which isn't a Line layer with its Output on.`);
  }
  if (stops.length) throw new Error(`This LightBurn design can't be carried over as it is:\n- ${[...new Set(stops)].join("\n- ")}`);
  if (unclear.length) {
    throw new Error(`LightBurn's Line can mean marking the surface or cutting through. Ask the user which each of these is, then pass it in lineLayers:\n- ${unclear.join("\n- ")}`);
  }

  // Inside LightBurn's drawing every number is in mm, and it also writes the unit after a line's width.
  const plain = (drawing: string) => drawing.replace(/(stroke-width:\s*[\d.]+)mm/g, "$1");
  const order = layers.map(({ kind }) => ["engrave", "score", "cut"].indexOf(kind));
  if (order.some((step, i) => i && step < order[i - 1]!)) warnings.push("LightBurn has these layers in another order. This job engraves first, then scores, then cuts.");
  if (design.pages > 1) warnings.push(`Only page ${design.page} of ${design.pages} is in this job, the one shown in LightBurn.`);
  return { layers: layers.map(layer => ({ ...layer, svg: plain(layer.svg!) })), warnings };
}

export async function planLightBurnJob({ lineLayers, ...placement }: Placement & { lineLayers?: LineKind[] }, options: M2Options = {}, url?: string) {
  const design = await readLightBurn(url);
  const { layers, warnings } = convertLightBurn(design, lineLayers);
  const { job, unusedColors } = await readLayers(layers);
  // Layers that don't burn may be drawn. Any other color is a shape whose settings are unknown.
  const known = new Set(design.layers.map(({ color }) => color.toLowerCase()));
  const strange = unusedColors.filter(color => !known.has(color));
  if (strange.length) throw new Error(`LightBurn's drawing has shapes in ${strange.join(", ")}, which matches none of its layers.`);
  const plan = await savePlan(job, placement, options);
  const all = [...warnings, ...(plan.warnings ?? [])];
  return { ...plan, ...(all.length ? { warnings: all } : {}) };
}
