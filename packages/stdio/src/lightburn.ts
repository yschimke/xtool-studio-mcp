/** Reads the design open in LightBurn on this computer, through its own MCP server. It only reads, and never talks to the laser. */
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
type LightBurnShape = { layer_index: number | null; hidden: boolean; id: number; child_count?: number };
export type LightBurnDesign = {
  speedUnit: string; distanceUnit: string; layers: LightBurnLayer[]; cuts: Cut[]; shapes: LightBurnShape[]; svg: string; page: number; pages: number;
};
export type LineKind = { layer: number; kind: "score" | "cut" };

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
    const settings = async () => ({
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
    const { svg } = await ask<{ svg: string }>("export_shapes", { ids: before.shapes.map(({ id }) => id) });
    // Lines from one moment with settings from another could burn at the wrong power.
    if (JSON.stringify({ ...await settings(), ...await listShapes() }) !== JSON.stringify(before)) throw new Error("The design changed in LightBurn while it was being read. Try again.");
    const { units, ...design } = before;
    return { ...design, svg, speedUnit: units.units, distanceUnit: units.distance_units };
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
  const { cuts, svg } = design;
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
    if (mode === "scan") {
      // LightBurn's guide doesn't say which unit the interval is in when distances are shown in inches.
      if (design.distanceUnit !== "mm") stops.push(`LightBurn shows distances in ${design.distanceUnit}. Choose millimeters in its settings, so that ${name}'s line interval is certain.`);
      return [{ kind: "engrave", ...settings, svg, color, fillTogether: true, lineSpacingMm: within(params.interval, "line interval", " mm", 0.05, 1) }];
    }
    if (typeof params.min_power === "number" && params.min_power < settings.powerPercent) {
      warnings.push(`${name} has a Min Power of ${params.min_power}%. This job uses its Max Power, ${settings.powerPercent}%, all the way round, including corners.`);
    }
    const chosen = lines.filter(({ layer }) => layer === cut.layer_index);
    if (chosen.length > 1) stops.push(`${name} is listed more than once in lineLayers.`);
    if (!chosen[0]) unclear.push(`${name}, ${color}, ${settings.powerPercent}% at ${settings.speedMmS} mm/s, passes: ${settings.passes}`);
    return [{ kind: chosen[0]?.kind ?? "score", ...settings, svg, color }];
  });
  for (const { layer } of lines) {
    if (!used.some(cut => cut.layer_index === layer && cut.mode === "cut")) stops.push(`lineLayers lists layer ${layer}, which isn't a Line layer with its Output on.`);
  }
  if (stops.length) throw new Error(`This LightBurn design can't be carried over as it is:\n- ${[...new Set(stops)].join("\n- ")}`);
  if (unclear.length) {
    throw new Error(`LightBurn's Line can mean marking the surface or cutting through. Ask the user which each of these is, then pass it in lineLayers:\n- ${unclear.join("\n- ")}`);
  }

  // Inside LightBurn's drawing every number is in mm, and it also writes the unit after a line's width.
  const plain = svg.replace(/(stroke-width:\s*[\d.]+)mm/g, "$1");
  const order = layers.map(({ kind }) => ["engrave", "score", "cut"].indexOf(kind));
  if (order.some((step, i) => i && step < order[i - 1]!)) warnings.push("LightBurn has these layers in another order. This job engraves first, then scores, then cuts.");
  if (design.pages > 1) warnings.push(`Only page ${design.page} of ${design.pages} is in this job, the one shown in LightBurn.`);
  return { layers: layers.map(layer => ({ ...layer, svg: plain })), warnings };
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
  return {
    ...plan, ...(all.length ? { warnings: all } : {}),
    notChecked: "LightBurn doesn't report a shape's own Power Scale, so a shape set below 100% would burn at its layer's full power. Ask the user if they changed it."
  };
}
