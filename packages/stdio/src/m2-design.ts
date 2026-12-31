/** Reads drawings, photos and text, and turns them into the lines a laser follows. Nothing here talks to the laser. */
import { readFile, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import jpeg from "jpeg-js";
import opentype from "opentype.js";
import { PNG } from "pngjs";
import svgpath from "svgpath";
import { bed, boxOf, flatten, isClosed, order, orderCuts, shift, type Box, type Kind, type Operation, type Point, type Settings } from "./m2-job.js";

export type Layer = Settings & {
  kind: Kind;
  svgPath?: string;
  /** The drawing itself, instead of its path. */
  svg?: string;
  /** Use only shapes drawn in this color. */
  color?: string;
  imagePath?: string;
  widthMm?: number;
  invert?: boolean;
  text?: string;
  fontPath?: string;
  heightMm?: number;
  /** Where an image or text goes, in the same coordinates as the drawing. */
  xMm?: number;
  yMm?: number;
  lineSpacingMm?: number;
  /** Fill all shapes as one, so that a shape inside another is a hole, as LightBurn does. Open shapes are refused. */
  fillTogether?: boolean;
};

/** An outline to fill. Holes are whatever `evenOdd` or the direction of its lines says they are. */
type Area = { lines: Point[][]; evenOdd: boolean };
type Stroke = { width: number; join: string; cap: string; miterLimit: number };
type Shape = { lines: Point[][]; fill?: string; stroke?: string; pen: Stroke; unevenStroke?: boolean; evenOdd: boolean };

/** CSS's basic colors. Others are refused by name, so that a layer's color can't miss a shape spelled differently. */
const named: Record<string, string> = {
  black: "#000000", silver: "#c0c0c0", gray: "#808080", grey: "#808080", white: "#ffffff", maroon: "#800000", red: "#ff0000", purple: "#800080",
  fuchsia: "#ff00ff", magenta: "#ff00ff", green: "#008000", lime: "#00ff00", olive: "#808000", yellow: "#ffff00", navy: "#000080", blue: "#0000ff",
  teal: "#008080", aqua: "#00ffff", cyan: "#00ffff", orange: "#ffa500"
};

export function normalizeColor(value: string | undefined): string | undefined {
  const color = value?.trim().toLowerCase();
  if (!color || color === "none" || color === "transparent") return undefined;
  if (named[color]) return named[color];
  if (/^#[\da-f]{3}$/.test(color)) return `#${[...color.slice(1)].map(c => c + c).join("")}`;
  const rgb = color.match(/^rgb\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)\s*\)$/);
  if (rgb) return `#${rgb.slice(1).map(n => Number(n).toString(16).padStart(2, "0")).join("")}`;
  // Patterns, gradients and see-through colors don't cover the whole shape, so treating them as solid would burn too much.
  if (!/^#[\da-f]{6}$/.test(color)) throw new Error(`"${value}" isn't a solid color this can read. Write it like #ff0000.`);
  return color;
}

const number = (value: string | undefined, fallback = 0): number => {
  if (value === undefined) return fallback;
  const match = value.trim().match(/^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(?:px)?$/i);
  if (!match) throw new Error(`The SVG has a size this can't read: ${value}. Inside the drawing, use plain numbers without units.`);
  return Number(match[1]);
};

function pathOf(tag: string, a: Record<string, string>): string {
  const n = (name: string) => number(a[name]);
  if (tag === "path") return a.d ?? "";
  if (tag === "line") return `M${n("x1")} ${n("y1")}L${n("x2")} ${n("y2")}`;
  if (tag === "polyline" || tag === "polygon") return a.points?.trim() ? `M${a.points.trim()}${tag === "polygon" ? "Z" : ""}` : "";
  if (tag === "circle" || tag === "ellipse") {
    const [cx, cy] = [n("cx"), n("cy")];
    const [rx, ry] = tag === "circle" ? [n("r"), n("r")] : [n("rx"), n("ry")];
    return rx > 0 && ry > 0 ? `M${cx - rx} ${cy}a${rx} ${ry} 0 1 0 ${rx * 2} 0a${rx} ${ry} 0 1 0 ${-rx * 2} 0Z` : "";
  }
  const [x, y, w, h] = [n("x"), n("y"), n("width"), n("height")];
  if (!(w > 0 && h > 0)) return "";
  const rx = Math.min(number(a.rx ?? a.ry), w / 2);
  const ry = Math.min(number(a.ry ?? a.rx), h / 2);
  if (!(rx > 0 && ry > 0)) return `M${x} ${y}h${w}v${h}h${-w}Z`;
  const arc = (dx: number, dy: number) => `a${rx} ${ry} 0 0 1 ${dx} ${dy}`;
  return `M${x + rx} ${y}h${w - 2 * rx}${arc(rx, ry)}v${h - 2 * ry}${arc(-rx, ry)}h${2 * rx - w}${arc(-rx, -ry)}v${2 * ry - h}${arc(rx, -ry)}Z`;
}

const ignored = new Set(["title", "desc", "metadata", "defs", "sodipodi:namedview"]);
const drawn = new Set(["path", "line", "polyline", "polygon", "circle", "ellipse", "rect"]);
const inherited = ["fill", "stroke", "stroke-width", "fill-rule", "visibility", "stroke-linejoin", "stroke-linecap", "stroke-miterlimit", "fill-opacity", "stroke-opacity"];

/** Every visible shape in an SVG, in millimeters. Refuses anything it would draw wrongly. */
export function readSvg(svg: string): Shape[] {
  const source = svg.replace(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>/g, "");
  const shapes: Shape[] = [];
  type Level = { tag: string; style: Record<string, string>; transforms: string[]; skip: boolean };
  const stack: Level[] = [{ tag: "", style: { fill: "#000000", "stroke-width": "1" }, transforms: [], skip: false }];
  let scale: string | undefined;
  for (const [, closing, tag, body, single] of source.matchAll(/<(\/?)([A-Za-z_][\w:.-]*)((?:[^<>"']|"[^"]*"|'[^']*')*?)(\/?)>/g)) {
    const parent = stack[stack.length - 1]!;
    if (closing) {
      if (parent.tag !== tag) throw new Error("The SVG's tags don't match up.");
      stack.pop();
      continue;
    }
    const a: Record<string, string> = {};
    for (const m of body!.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) a[m[1]!] = m[2] ?? m[3]!;
    for (const m of (a.style ?? "").matchAll(/([\w-]+)\s*:\s*([^;]+)/g)) {
      if (m[1] === "transform") throw new Error("The SVG has a transform inside a style, which this can't read. Flatten it first.");
      a[m[1]!] = m[2]!.replace(/!\s*important/i, "").trim();
    }
    const level: Level = {
      tag: tag!, style: { ...parent.style }, transforms: [...parent.transforms], skip: parent.skip || ignored.has(tag!)
    };
    for (const name of inherited) if (a[name] !== undefined && a[name] !== "inherit") level.style[name] = a[name];
    const visible = (name: string, value: string | undefined) => {
      const amount = value === undefined ? 1 : Number(value.trim().replace(/^([\d.]+)%$/, (_, n) => String(Number(n) / 100)));
      if (amount !== 0 && amount !== 1 && !level.skip) throw new Error(`The SVG has a part-transparent shape (${name}), which a laser can't draw. Make it solid or remove it.`);
      return amount !== 0;
    };
    // Nothing inside a hidden or fully transparent group can show itself again.
    if (a.display === "none" || (a.opacity !== undefined && !visible("opacity", a.opacity))) level.skip = true;
    if (!single) stack.push(level);
    if (level.skip) continue;
    for (const name of ["clip-path", "mask", "filter", "class", "stroke-dasharray", "vector-effect", "marker", "marker-start", "marker-mid", "marker-end"]) {
      if (a[name] && a[name] !== "none") throw new Error(`The SVG uses ${name}, which this can't follow. Flatten it to plain paths first.`);
    }
    if (a.transform && !/^(?:[\s,]*(?:matrix|translate|scale|rotate|skewX|skewY)\s*\((?:[\s,]*[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)+\s*\))*\s*$/i.test(a.transform)) {
      throw new Error(`The SVG has a transform this can't read: ${a.transform.slice(0, 80)}`);
    }
    if (tag === "svg") {
      if (a.transform) throw new Error("The SVG has a transform on its outermost element. Move it to a group inside.");
      if (scale !== undefined) throw new Error("The SVG has another SVG inside it. Flatten it first.");
      const [width, height] = [a.width, a.height].map(size => Number(size?.match(/^\s*([\d.]+)\s*mm\s*$/)?.[1]));
      const box = a.viewBox?.trim().split(/[\s,]+/).map(Number) ?? [];
      if (!(width! > 0 && height! > 0) || box.length !== 4 || !box.every(n => Number.isFinite(n)) || !(box[2]! > 0 && box[3]! > 0)) {
        throw new Error("The SVG needs a width and height in mm, and a viewBox.");
      }
      const [sx, sy] = [width! / box[2]!, height! / box[3]!];
      if (Math.abs(sx / sy - 1) > 0.001) throw new Error("The SVG's viewBox has a different shape from its width and height.");
      scale = `matrix(${sx} 0 0 ${sy} ${-box[0]! * sx} ${-box[1]! * sy})`;
      level.transforms.push(scale);
      continue;
    }
    if (scale === undefined) throw new Error("This isn't an SVG drawing.");
    if (a.transform) level.transforms.push(a.transform);
    if (tag === "g") continue;
    if (!drawn.has(tag!)) throw new Error(`The SVG has a <${tag}>, which this can't read. Flatten it to plain paths first.`);
    if (["hidden", "collapse"].includes(level.style.visibility!)) continue;
    const d = pathOf(tag!, a);
    if (!d) continue;
    // Outermost transform last: svgpath applies them in the order they are written, right to left.
    const path = level.transforms.reduceRight((p, t) => svgpath(p).transform(t).toString(), d);
    const probe = level.transforms.reduceRight((p, t) => svgpath(p).transform(t).toString(), "M0 0L1 0L1 1");
    const [o, u, v] = [...probe.matchAll(/-?[\d.]+(?:e-?\d+)?/g)].map(Number).reduce<number[][]>((all, n, i) => (i % 2 ? all[all.length - 1]!.push(n) : all.push([n]), all), []);
    const [ux, uy, vx, vy] = [u![0]! - o![0]!, u![1]! - o![1]!, v![0]! - u![0]!, v![1]! - u![1]!];
    // Stretched or skewed drawings have strokes that are thicker in some directions than others.
    const unevenStroke = Math.abs(Math.hypot(ux, uy) / Math.hypot(vx, vy) - 1) > 0.001 || Math.abs(ux * vx + uy * vy) > 0.001 * Math.hypot(ux, uy) * Math.hypot(vx, vy);
    const area = Math.abs(ux * vy - uy * vx);
    const { style } = level;
    const pen = {
      width: number(style["stroke-width"], 1) * Math.sqrt(area), join: style["stroke-linejoin"] ?? "miter", cap: style["stroke-linecap"] ?? "butt",
      miterLimit: number(style["stroke-miterlimit"], 4)
    };
    if (!["miter", "round", "bevel"].includes(pen.join) || !["butt", "round", "square"].includes(pen.cap)) {
      throw new Error(`The SVG has a stroke style this can't draw (${pen.join} joins, ${pen.cap} ends). Convert the stroke to a filled path first.`);
    }
    shapes.push({
      lines: flatten(path), pen, unevenStroke, evenOdd: style["fill-rule"] === "evenodd",
      fill: visible("fill-opacity", style["fill-opacity"]) ? normalizeColor(style.fill) : undefined,
      stroke: visible("stroke-opacity", style["stroke-opacity"]) && pen.width > 0 ? normalizeColor(style.stroke) : undefined
    });
  }
  if (scale === undefined) throw new Error("This isn't an SVG drawing.");
  if (stack.length !== 1) throw new Error("The SVG is cut off.");
  return shapes.filter(({ fill, stroke }) => fill || stroke);
}

/** The area a stroke covers: a strip along each piece, plus its joins and ends. */
function strokeAreas(lines: Point[][], { width, join, cap, miterLimit }: Stroke): Area[] {
  const r = width / 2;
  const areas: Area[] = [];
  const add = (...points: Point[]) => areas.push({ evenOdd: false, lines: [points] });
  const dot = ([x, y]: Point) => add(...Array.from({ length: 32 }, (_, k): Point => [x + r * Math.cos(k * Math.PI / 16), y + r * Math.sin(k * Math.PI / 16)]));
  for (const line of lines) {
    const points = line.filter((p, i) => !i || Math.hypot(p[0] - line[i - 1]![0], p[1] - line[i - 1]![1]) > 1e-6);
    const pieces = points.slice(1).map((b, i) => {
      const a = points[i]!;
      const size = Math.hypot(b[0] - a[0], b[1] - a[1]);
      return { a, b, dx: (b[0] - a[0]) / size * r, dy: (b[1] - a[1]) / size * r };
    });
    if (!pieces.length) continue;
    const closed = isClosed(line);
    pieces.forEach(({ a, b, dx, dy }, i) => {
      add([a[0] - dy, a[1] + dx], [b[0] - dy, b[1] + dx], [b[0] + dy, b[1] - dx], [a[0] + dy, a[1] - dx]);
      const next = pieces[i + 1] ?? (closed ? pieces[0] : undefined);
      if (!next) return;
      if (join === "round") return dot(b);
      // The gap is on the outside of the turn.
      const side = dx * next.dy - dy * next.dx > 0 ? 1 : -1;
      const [n1, n2]: Point[] = [[dy * side, -dx * side], [next.dy * side, -next.dx * side]];
      const cos = (n1![0] * n2![0] + n1![1] * n2![1]) / (r * r);
      const corner: Point[] = [b, [b[0] + n1![0], b[1] + n1![1]]];
      if (join === "miter" && cos > -0.9999 && Math.sqrt(2 / (1 + cos)) <= miterLimit) {
        corner.push([b[0] + (n1![0] + n2![0]) / (1 + cos), b[1] + (n1![1] + n2![1]) / (1 + cos)]);
      }
      add(...corner, [b[0] + n2![0], b[1] + n2![1]]);
    });
    if (closed || cap === "butt") continue;
    const [first, last] = [pieces[0]!, pieces[pieces.length - 1]!];
    for (const [p, dx, dy] of [[first.a, -first.dx, -first.dy], [last.b, last.dx, last.dy]] as [Point, number, number][]) {
      if (cap === "round") dot(p);
      else add([p[0] - dy, p[1] + dx], [p[0] - dy + dx, p[1] + dx + dy], [p[0] + dy + dx, p[1] - dx + dy], [p[0] + dy, p[1] - dx]);
    }
  }
  return areas;
}

/** Limits the work a small file can ask for. A real design needs far fewer. */
const maxCrossings = 5_000_000;

/** Horizontal rows that fill every area, once each however much the areas overlap. */
export function fillRows(areas: Area[], spacing: number): Point[][] {
  const outlines = areas.flatMap(({ lines }) => lines);
  if (!outlines.length) return [];
  const { left, top, right, bottom } = boxOf(outlines);
  if (!(right - left <= bed.width && bottom - top <= bed.height)) throw new Error("The design is larger than the laser's bed. Make it smaller.");
  let crossed = 0;
  const rows = new Map<number, [number, number][]>();
  for (const { lines, evenOdd } of areas) {
    const crossings = new Map<number, [x: number, direction: number][]>();
    for (const line of lines) line.forEach((a, i) => {
      const b = line[(i + 1) % line.length]!;
      const [low, high] = a[1] < b[1] ? [a, b] : [b, a];
      // Rows sit halfway between multiples of the spacing, so shapes on round numbers don't graze them.
      // Start a row early and compare each row's own y: a rounded first row can miss one of the two edges that meet on it,
      // which would fill the gaps in that row instead of the shapes.
      for (let row = Math.ceil(low[1] / spacing - 0.5) - 1; (row + 0.5) * spacing < high[1]; row++) {
        const y = (row + 0.5) * spacing;
        if (y < low[1]) continue;
        const x = low[0] + (high[0] - low[0]) * (y - low[1]) / (high[1] - low[1]);
        if (++crossed > maxCrossings) throw new Error("The design is too detailed to engrave this way.");
        const found = crossings.get(row);
        if (found) found.push([x, a[1] < b[1] ? 1 : -1]); else crossings.set(row, [[x, a[1] < b[1] ? 1 : -1]]);
      }
    });
    for (const [row, found] of crossings) {
      found.sort((p, q) => p[0] - q[0]);
      const spans = rows.get(row) ?? [];
      let wound = 0;
      found.forEach(([x, direction], i) => {
        wound += evenOdd ? 1 : direction;
        const next = found[i + 1];
        if (next && (evenOdd ? wound % 2 : wound)) spans.push([x, next[0]]);
      });
      rows.set(row, spans);
    }
  }
  return serpentine([...rows].map(([row, spans]) => ({ y: (row + 0.5) * spacing, spans })));
}

/** Works out each row again another way, and refuses rows that don't match the art, such as one filled inside out. */
export function checkRows(rows: Point[][], areas: Area[], spacing: number): void {
  type Span = [number, number];
  const rowOf = (y: number) => Math.round(y / spacing - 0.5);
  const got = new Map<number, Span[]>();
  for (const [a, b] of rows) {
    const row = rowOf(a![1]);
    const span: Span = [Math.min(a![0], b![0]), Math.max(a![0], b![0])];
    const spans = got.get(row);
    if (spans) spans.push(span); else got.set(row, [span]);
  }
  // What the art covers a hair to one side of each row, so no corner is ever exactly on it.
  const covered = (nudge: number) => {
    const wanted = new Map<number, Span[]>();
    for (const { lines, evenOdd } of areas) {
      const edges = new Map<number, [x: number, direction: number][]>();
      for (const line of lines) line.forEach((a, i) => {
        const b = line[(i + 1) % line.length]!;
        for (let row = rowOf(Math.min(a[1], b[1])) - 1; row <= rowOf(Math.max(a[1], b[1])) + 1; row++) {
          const y = (row + 0.5) * spacing + nudge;
          if ((a[1] > y) === (b[1] > y)) continue;
          const edge: [number, number] = [a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]), a[1] > y ? -1 : 1];
          const found = edges.get(row);
          if (found) found.push(edge); else edges.set(row, [edge]);
        }
      });
      for (const [row, found] of edges) {
        const spans = wanted.get(row) ?? [];
        let inside = 0;
        found.sort((p, q) => p[0] - q[0]).forEach(([x, direction], i) => {
          inside += evenOdd ? 1 : direction;
          if (found[i + 1] && (evenOdd ? inside % 2 : inside)) spans.push([x, found[i + 1]![0]]);
        });
        wanted.set(row, spans);
      }
    }
    return wanted;
  };
  const [above, below] = [covered(-1e-6), covered(1e-6)];
  for (const row of new Set([...got.keys(), ...above.keys(), ...below.keys()])) {
    const burned = got.get(row) ?? [];
    // An edge that lies along the row may count either way.
    if (Math.min(mismatch(burned, above.get(row) ?? []), mismatch(burned, below.get(row) ?? [])) > 0.5) {
      throw new Error(`The engraving doesn't match the design ${((row + 0.5) * spacing).toFixed(2)} mm down, so it would leave a stray line. Nothing was planned. Please report this with the SVG.`);
    }
  }
}

/** How much of a row, in mm, is covered by only one of two sets of spans. */
function mismatch(a: [number, number][], b: [number, number][]): number {
  const ends = [...a.flatMap(([from, to]) => [[from, 1, 0], [to, -1, 0]]), ...b.flatMap(([from, to]) => [[from, 0, 1], [to, 0, -1]])];
  let [inA, inB, last, total] = [0, 0, 0, 0];
  for (const [x, da, db] of ends.sort((p, q) => p[0]! - q[0]!)) {
    if (inA > 0 !== inB > 0) total += x! - last;
    last = x!;
    inA += da!;
    inB += db!;
  }
  // Specks too small to burn are left out on purpose.
  return Math.max(0, total - 0.03 * b.length);
}

/** Join touching spans, drop specks, and alternate the direction of each row. */
function serpentine(rows: { y: number; spans: [number, number][] }[]): Point[][] {
  const lines: Point[][] = [];
  let forward = true;
  for (const { y, spans } of rows.sort((a, b) => a.y - b.y)) {
    const joined: [number, number][] = [];
    for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
      const last = joined[joined.length - 1];
      if (last && from <= last[1] + 0.01) last[1] = Math.max(last[1], to);
      else joined.push([from, to]);
    }
    const kept = joined.filter(([from, to]) => to - from > 0.03).map(([from, to]): Point[] => forward ? [[from, y], [to, y]] : [[to, y], [from, y]]);
    if (!kept.length) continue;
    lines.push(...(forward ? kept : kept.reverse()));
    forward = !forward;
  }
  return lines;
}

/** Turn a photo into rows of dots, darker where the photo is darker. */
export function photoRows(image: { width: number; height: number; data: Uint8Array }, widthMm: number, spacing: number, invert = false): Point[][] {
  const columns = Math.round(widthMm / spacing);
  const count = Math.round(columns * image.height / image.width);
  if (columns < 2 || count < 2 || columns * count > 4_000_000) throw new Error("The photo is too small or too large at that size.");
  let carried = new Float64Array(columns + 2);
  const rows: { y: number; spans: [number, number][] }[] = [];
  for (let row = 0; row < count; row++) {
    const next = new Float64Array(columns + 2);
    const spans: [number, number][] = [];
    for (let column = 0; column < columns; column++) {
      const [x0, x1] = [column, column + 1].map(n => Math.floor(n * image.width / columns)) as Point;
      const [y0, y1] = [row, row + 1].map(n => Math.floor(n * image.height / count)) as Point;
      let [dark, samples] = [0, 0];
      for (let y = y0; y < Math.max(y1, y0 + 1); y++) for (let x = x0; x < Math.max(x1, x0 + 1); x++) {
        const i = (y * image.width + x) * 4;
        const light = (0.299 * image.data[i]! + 0.587 * image.data[i + 1]! + 0.114 * image.data[i + 2]!) / 255;
        dark += (invert ? light : 1 - light) * image.data[i + 3]! / 255;
        samples++;
      }
      // Floyd-Steinberg: pass what each dot got wrong on to its neighbours.
      const want = dark / samples + carried[column + 1]!;
      const on = want >= 0.5;
      const error = want - (on ? 1 : 0);
      carried[column + 2]! += error * 7 / 16;
      next[column]! += error * 3 / 16;
      next[column + 1]! += error * 5 / 16;
      next[column + 2]! += error / 16;
      if (on) spans.push([column * spacing, (column + 1) * spacing]);
    }
    carried = next;
    rows.push({ y: (row + 0.5) * spacing, spans });
  }
  return serpentine(rows);
}

async function readLimited(path: string, extensions: RegExp, maxMb: number): Promise<Buffer> {
  if (!isAbsolute(path) || !extensions.test(path)) throw new Error(`${path} must be an absolute path to a ${extensions.source.replace(/[^a-z|]/g, "").split("|").join(" or ")} file.`);
  if ((await stat(path)).size > maxMb * 1_000_000) throw new Error(`${path} is larger than ${maxMb} MB.`);
  return readFile(path);
}

async function readLayer(layer: Layer, unused: Map<string, Set<string>>): Promise<Pick<Operation, "lines" | "rows" | "spacing">> {
  const spacing = layer.lineSpacingMm ?? 0.1;
  const at = (lines: Point[][]) => shift(lines, layer.xMm ?? 0, layer.yMm ?? 0);
  if ([layer.svgPath, layer.svg, layer.imagePath, layer.text].filter(Boolean).length !== 1) throw new Error("Give each step exactly one of svgPath, imagePath or text.");
  if (layer.imagePath) {
    if (layer.kind !== "engrave") throw new Error("Photos can only be engraved.");
    if (!layer.widthMm) throw new Error("A photo needs widthMm.");
    const file = await readLimited(layer.imagePath, /\.(png|jpg|jpeg)$/i, 20);
    // A PNG's size is in its first bytes. A small file can hold a picture too big for memory.
    if (/\.png$/i.test(layer.imagePath) && (file.length < 24 || file.readUInt32BE(16) * file.readUInt32BE(20) > 50_000_000)) {
      throw new Error("The photo is damaged or has more than 50 million pixels. Make it smaller first.");
    }
    const image = /\.png$/i.test(layer.imagePath) ? PNG.sync.read(file) : jpeg.decode(file, { useTArray: true, maxMemoryUsageInMB: 512 });
    return { lines: at(photoRows(image, layer.widthMm, spacing, layer.invert)), rows: true, spacing };
  }
  let shapes: Shape[];
  if (layer.text) {
    if (!layer.fontPath || !layer.heightMm) throw new Error("Text needs fontPath and heightMm.");
    const file = await readLimited(layer.fontPath, /\.(ttf|otf)$/i, 30);
    const font = opentype.parse(file.buffer.slice(file.byteOffset, file.byteOffset + file.length) as ArrayBuffer);
    const missing = [...layer.text].find(c => c.trim() && font.charToGlyphIndex(c) === 0);
    if (missing) throw new Error(`The font has no "${missing}".`);
    const lines = flatten(font.getPath(layer.text, 0, 0, layer.heightMm).toPathData(4));
    if (!lines.length) throw new Error("The text is empty.");
    const box = boxOf(lines);
    shapes = [{ lines: at(shift(lines, -box.left, -box.top)), fill: "#000000", pen: { width: 0, join: "round", cap: "round", miterLimit: 4 }, evenOdd: false }];
  } else {
    const source = layer.svgPath ?? "The drawing";
    const all = readSvg(layer.svg ?? (await readLimited(layer.svgPath!, /\.(svg)$/i, 5)).toString("utf8"));
    const color = normalizeColor(layer.color);
    const colors = unused.get(source) ?? new Set(all.flatMap(({ fill, stroke }) => [fill, stroke]).filter(c => c !== undefined));
    if (color) colors.delete(color); else colors.clear();
    unused.set(source, colors);
    shapes = color ? all.filter(({ fill, stroke }) => fill === color || stroke === color) : all;
    if (!shapes.length) throw new Error(`${source} has nothing drawn in ${layer.color ?? "any color"}.`);
    if (color) shapes = shapes.map(shape => ({ ...shape, fill: shape.fill === color ? color : undefined, stroke: shape.stroke === color ? color : undefined }));
  }
  if (layer.kind !== "engrave") {
    // Two identical outlines would burn the same line twice.
    const lines = new Map(shapes.flatMap(shape => shape.lines).map(line => [line.map(p => p.map(n => n.toFixed(2)).join()).join(" "), line]));
    return { lines: order([...lines.values()]) };
  }
  if (shapes.some(({ stroke, unevenStroke }) => stroke && unevenStroke)) {
    throw new Error("The SVG has a stroke that was stretched or skewed, so its thickness varies. Convert the stroke to a filled path first.");
  }
  if (layer.fillTogether && shapes.some(({ lines, fill, stroke }) => !fill || stroke || !lines.every(isClosed))) {
    throw new Error(`A shape in ${layer.color ?? "the design"} isn't a closed outline, so it can't be filled. Close it, or move it to another layer.`);
  }
  const areas = layer.fillTogether ? [{ lines: shapes.flatMap(({ lines }) => lines), evenOdd: true }] : shapes.flatMap(({ lines, fill, stroke, pen, evenOdd }): Area[] => [
    ...(fill ? [{ lines, evenOdd }] : []), ...(stroke ? strokeAreas(lines, { ...pen, width: Math.max(pen.width, spacing) }) : [])
  ]);
  const lines = fillRows(areas, spacing);
  checkRows(lines, areas, spacing);
  if (!lines.length) throw new Error("A step has nothing to engrave. Only filled shapes and strokes can be engraved.");
  return { lines, rows: true, spacing };
}

const kinds: Kind[] = ["engrave", "score", "cut"];

/** Read every step, engraving before scoring before cutting, so nothing is loose before it is marked. */
export async function readLayers(layers: Layer[]): Promise<{ job: Operation[]; unusedColors: string[] }> {
  const unused = new Map<string, Set<string>>();
  const job: Operation[] = [];
  for (const kind of kinds) for (const layer of layers.filter(layer => layer.kind === kind)) {
    const { powerPercent, speedMmS, passes } = layer;
    job.push({ kind, settings: { powerPercent, speedMmS, passes }, ...await readLayer(layer, unused) });
  }
  const cuts = orderCuts(job.filter(({ kind }) => kind === "cut"));
  return { job: [...job.filter(({ kind }) => kind !== "cut"), ...cuts], unusedColors: [...new Set([...unused.values()].flatMap(colors => [...colors]))] };
}

/** Digits as strokes, like a calculator's, so labels need no font. */
const segments: Record<string, string> = { 0: "abcdef", 1: "bc", 2: "abged", 3: "abgcd", 4: "fgbc", 5: "afgcd", 6: "afgedc", 7: "abc", 8: "abcdefg", 9: "abcdfg" };
const strokes: Record<string, [Point, Point]> = {
  a: [[0, 0], [1, 0]], b: [[1, 0], [1, 1]], c: [[1, 1], [1, 2]], d: [[0, 2], [1, 2]], e: [[0, 1], [0, 2]], f: [[0, 0], [0, 1]], g: [[0, 1], [1, 1]]
};
const digits = (value: number, x: number, y: number, size: number): Point[][] => [...String(Math.round(value))].flatMap((digit, i) =>
  [...segments[digit]!].map(name => strokes[name]!.map(([dx, dy]): Point => [x + i * size * 0.8 + dx * size / 2, y + dy * size / 2])));

export type Grid = { kind: Kind; powers: number[]; speeds: number[]; passes: number; cellMm: number; gapMm: number; lineSpacingMm?: number; label?: Settings };

/** Small squares, each with its own power (across) and speed (down), to find settings for a material. */
export function testGrid({ kind, powers, speeds, passes, cellMm, gapMm, lineSpacingMm = 0.1, label }: Grid) {
  const [marginX, marginY] = label ? [7, 5] : [0, 0];
  const cells = speeds.flatMap((speedMmS, row) => powers.map((powerPercent, column) => {
    const [x, y] = [marginX + column * (cellMm + gapMm), marginY + row * (cellMm + gapMm)];
    const square: Point[] = [[x, y], [x + cellMm, y], [x + cellMm, y + cellMm], [x, y + cellMm], [x, y]];
    return { row: row + 1, column: column + 1, powerPercent, speedMmS, square };
  }));
  const job: Operation[] = cells.map(({ powerPercent, speedMmS, square }) => ({
    kind, settings: { powerPercent, speedMmS, passes },
    ...(kind === "engrave" ? { lines: fillRows([{ lines: [square], evenOdd: false }], lineSpacingMm), rows: true, spacing: lineSpacingMm } : { lines: [square] })
  }));
  if (label) {
    const lines = [
      ...powers.flatMap((power, i) => digits(power, marginX + i * (cellMm + gapMm), 0, 3)),
      ...speeds.flatMap((speed, i) => digits(speed, 0, marginY + i * (cellMm + gapMm) + (cellMm - 3) / 2, 3))
    ];
    job.unshift({ kind: "score", settings: label, lines });
  }
  return { job, legend: cells.map(({ square: _, ...cell }) => cell) };
}

/** Move a job so its outline, or its page, starts at `leftMm`, `topMm` on the bed. */
export function placeJob(job: Operation[], leftMm: number, topMm: number, align: "design" | "page" = "design"): Operation[] {
  const box: Pick<Box, "left" | "top"> = align === "page" ? { left: 0, top: 0 } : boxOf(job.flatMap(({ lines }) => lines));
  return job.map(step => ({ ...step, lines: shift(step.lines, leftMm - box.left, topMm - box.top) }));
}
