/**
 * Turns SVG outlines into a job for an xTool M2 with the 20W blue laser. Nothing here talks to the laser.
 *
 * Only cuts along lines are supported, because that is the only kind of 20W job whose format has been seen on a real M2.
 * Filled engraving, images, the 10W and 40W heads, the rotary tool and the riser all use other settings.
 */
import { shapeToPathD, svgToDesign, type Shape } from "@xtool-mcp/core";
import svgpath from "svgpath";

export type Point = [x: number, y: number];
export type Box = { left: number; top: number; right: number; bottom: number };
export type Settings = { operation: "cut" | "mark";  powerPercent: number; speedMmS: number; passes: number };
/** What the fitted head's own calibration file says about where its beam lands. */
export type Calibration = { offsetX: number; offsetY: number; maxDistance: number };

export const bed = { width: 432, height: 339 };
/** Distance between the focus sensor's reading and the height the head works at. */
const focusGap = 5.7;
/** Fixed distance from the head's position to its beam, before calibration. */
const headOffsetY = 9.8;
/** The most energy a mark may use, in joules per millimeter. Cutting 3 mm plywood takes about 2.5. */
const markLimit = 0.1;

/** Refuse a mark strong enough to risk cutting through, because marks don't need the base plate covered. */
export function checkSettings({ operation, powerPercent, speedMmS, passes }: Settings): void {
  if (operation === "mark" && 20 * powerPercent / 100 / speedMmS * passes > markLimit) {
    throw new Error("Those settings are too strong for a mark. Use less power, more speed, or fewer passes.");
  }
}

/** How far a line may stray from the true curve. */
const tolerance = 0.02;
const maxPoints = 200_000;

function flatten(d: string): Point[][] {
  const path = svgpath(d);
  const problem = (path as unknown as { err?: string }).err;
  if (problem) throw new Error(`The SVG has a path that can't be read: ${problem}`);
  const lines: Point[][] = [];
  let line: Point[] = [];
  let at: Point = [0, 0];
  let start: Point = [0, 0];
  const add = (point: Point) => {
    if (!line.length) line.push(at);
    line.push(point);
    at = point;
  };
  const finish = () => {
    if (line.length > 1) lines.push(line);
    line = [];
  };
  const curve = (controls: Point[]) => {
    const all = [at, ...controls];
    // The largest bend between control points bounds the error of splitting into equal steps.
    let bend = 0;
    for (let i = 0; i + 2 < all.length; i++) {
      const [a, b, c] = [all[i]!, all[i + 1]!, all[i + 2]!];
      bend = Math.max(bend, Math.hypot(a[0] - 2 * b[0] + c[0], a[1] - 2 * b[1] + c[1]));
    }
    const degree = controls.length;
    const steps = Math.min(2000, Math.max(1, Math.ceil(Math.sqrt(degree * (degree - 1) * bend / (8 * tolerance)))));
    for (let step = 1; step <= steps; step++) {
      const t = step / steps;
      let points = all;
      while (points.length > 1) {
        points = points.slice(1).map((p, i): Point =>
          [points[i]![0] + (p[0] - points[i]![0]) * t, points[i]![1] + (p[1] - points[i]![1]) * t]);
      }
      add(points[0]!);
    }
  };
  path.abs().unshort().unarc().iterate(segment => {
    const [command, ...n] = segment as unknown as [string, ...number[]];
    const pairs: Point[] = [];
    for (let i = 0; i + 1 < n.length; i += 2) pairs.push([n[i]!, n[i + 1]!]);
    if (command === "M") { finish(); at = start = pairs[0]!; }
    else if (command === "L") add(pairs[0]!);
    else if (command === "H") add([n[0]!, at[1]]);
    else if (command === "V") add([at[0], n[0]!]);
    else if (command === "C" || command === "Q") curve(pairs);
    else if (command === "Z") {
      if (Math.hypot(at[0] - start[0], at[1] - start[1]) > 1e-6) add(start);
      finish();
      at = start;
    } else throw new Error(`The SVG uses a path command this can't cut: ${command}`);
  });
  finish();
  return lines;
}

function outline(shape: Shape): string {
  if (shape.kind !== "rect" || !shape.rx) return shapeToPathD(shape);
  const { x, y, width, height } = shape;
  const r = Math.min(shape.rx, width / 2, height / 2);
  const arc = (dx: number, dy: number) => `a ${r} ${r} 0 0 1 ${dx} ${dy}`;
  return `M ${x + r} ${y} H ${x + width - r} ${arc(r, r)} V ${y + height - r} ${arc(-r, r)} ` +
    `H ${x + r} ${arc(-r, -r)} V ${y + r} ${arc(r, -r)} Z`;
}

export function boxOf(lines: Point[][]): Box {
  const box = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
  for (const line of lines) for (const [x, y] of line) {
    box.left = Math.min(box.left, x);
    box.right = Math.max(box.right, x);
    box.top = Math.min(box.top, y);
    box.bottom = Math.max(box.bottom, y);
  }
  return box;
}

const isClosed = (line: Point[]) => {
  const [a, b] = [line[0]!, line[line.length - 1]!];
  return line.length > 3 && Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.001;
};

function contains(line: Point[], [x, y]: Point): boolean {
  let inside = false;
  for (let i = 0, j = line.length - 1; i < line.length; j = i++) {
    const [a, b] = [line[i]!, line[j]!];
    if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
}

/** Cut holes before the outline around them, so nothing moves before its holes are done. */
function order(lines: Point[][]): Point[][] {
  const left = lines.map(line => ({
    line, depth: lines.filter(other => other !== line && isClosed(other) && contains(other, line[0]!)).length
  }));
  const ordered: Point[][] = [];
  let at: Point = [0, 0];
  while (left.length) {
    const depth = Math.max(...left.map(item => item.depth));
    let best = -1;
    let distance = Infinity;
    left.forEach((item, i) => {
      const gap = Math.hypot(item.line[0]![0] - at[0], item.line[0]![1] - at[1]);
      if (item.depth === depth && gap < distance) [best, distance] = [i, gap];
    });
    const [{ line }] = left.splice(best, 1) as [typeof left[number]];
    ordered.push(line);
    at = line[line.length - 1]!;
  }
  return ordered;
}

/** Read an SVG's outlines and put their top-left corner at `leftMm`, `topMm` on the bed. */
export function placeSvg(svg: string, leftMm: number, topMm: number): Point[][] {
  for (const [rect] of svg.matchAll(/<rect\b[^>]*>/gi)) {
    const [rx, ry] = ["rx", "ry"].map(name => rect.match(new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)`, "i"))?.[1]);
    if (ry !== undefined && ry !== rx) throw new Error("The SVG has a rectangle whose rx and ry differ. Convert it to a path first.");
  }
  const { shapes } = svgToDesign(svg);
  const lines = shapes.flatMap(shape => flatten(outline(shape)));
  if (!lines.length) throw new Error("The SVG has no lines to cut.");
  if (lines.length > 2000 || lines.reduce((sum, line) => sum + line.length, 0) > maxPoints) {
    throw new Error("The SVG is too detailed to send this way.");
  }
  if (lines.some(line => line.some(point => !point.every(Number.isFinite)))) throw new Error("The SVG has an invalid coordinate.");
  const box = boxOf(lines);
  return order(lines.map(line => line.map(([x, y]): Point => [x - box.left + leftMm, y - box.top + topMm])));
}

/** Where the head has to be for its beam to land on `point`. */
export const headPosition = ([x, y]: Point, calibration: Calibration): Point =>
  [x - calibration.offsetX, y - headOffsetY - calibration.offsetY];

export function readCalibration(file: Record<string, unknown>): Calibration {
  const [offsetX, offsetY, maxDistance] = [file.touch_offset_x, file.touch_offset_y, file.maxZVDistance].map(Number) as Point & number[];
  if (![offsetX, offsetY, maxDistance].every(Number.isFinite) || Math.abs(offsetX!) > 6 || Math.abs(offsetY!) > 6 ||
      maxDistance! < 15 || maxDistance! > 40) {
    throw new Error("The laser head has no usable calibration. Calibrate it in xTool Studio first.");
  }
  return { offsetX: offsetX!, offsetY: offsetY!, maxDistance: maxDistance! };
}

const round = (value: number) => String(Number(value.toFixed(3)));

/** Every line that isn't a movement, exactly as the M2 was sent it for a 20W cut. The checker allows no others. */
const setup = [
  'G198 P85 "M9401 D2 V500"', "M9064 B3", 'G198 P70 "M9064 B3"', 'G198 P78 "M9064 B3"', "M9039 C2",
  'G198 P69 "M9039 C2"', 'G198 P76 "M9039 V50"', 'G198 P76 "M9043 H11 I11 J11 K11 L11 M11"'
];
const cutHeader = ["M1001 S2P0A150", "M1002 S0P1A1000", "M32 X1000Y1000"];
const start = ["G90", "G0 F3000"];
const headStart = "G0 X0 Y0 U0 F7200";
const end = ["G1 Z0 F1200 S0", "G1 X0 Y0 U0 F18000"];

export function buildGcode(lines: Point[][], settings: Settings, calibration: Calibration, distance: number): string {
  if (!(distance > focusGap && distance <= calibration.maxDistance + 0.5)) {
    throw new Error(`The laser measured ${distance} mm to the surface, which is outside its working range.`);
  }
  checkSettings(settings);
  const box = boxOf(lines);
  const power = Math.round(settings.powerPercent * 10);
  const out = [
    ...start, "", "# JS002 HEAD", headStart, '# WorkingInfo={"head":4}', '# WorkingInfo={"proc_mode":[1]}',
    `# WorkingInfo={"thickness":${(calibration.maxDistance - distance).toFixed(1)}}`,
    `# WorkingInfo={"process_bbox":[${[box.left, box.top, box.right, box.bottom].map(round).join(",")}]}`,
    `# WorkingInfo={"max_power":${round(settings.powerPercent)}}`, `# WorkingInfo={"min_speed":${round(settings.speedMmS)}}`,
    ...setup, "", "# JS002 VECTOR HEAD", "# motion_start", ...cutHeader, "",
    `# blockConfig={"powerFactor": ${power / 1000}, "isVector": true} `
  ];
  let focused = false;
  for (let pass = 0; pass < settings.passes; pass++) {
    for (const line of lines) {
      const [first, ...rest] = line.map(point => {
        const [x, y] = headPosition(point, calibration);
        return `X${round(x)}Y${round(y)}`;
      });
      out.push(`G0${first}`);
      if (!focused) out.push(`G0Z${round(distance - focusGap)}`, `G0${first}`);
      focused = true;
      rest.forEach((to, i) => out.push(`G1${to}${i ? "" : `S${power}F${round(settings.speedMmS * 60)}`}`));
    }
  }
  out.push("# JS002 END", ...end, "");
  return out.join("\n");
}

/** Re-read a finished job as the laser would, and refuse it if the beam could go anywhere or do anything not asked for. */
export function checkGcode(gcode: string, lines: Point[][], settings: Settings, calibration: Calibration, distance: number): void {
  const box = boxOf(lines);
  const [left, top] = headPosition([box.left, box.top], calibration);
  const [right, bottom] = headPosition([box.right, box.bottom], calibration);
  const slack = 0.002;
  if (left < 0 || top < 0 || right > bed.width || bottom > bed.height - headOffsetY) {
    throw new Error("The design reaches past where the beam can go. Move it further onto the bed.");
  }
  const refuse = (line: string, why: string) => { throw new Error(`The job failed its safety check: ${why} (${line}). Nothing was sent.`); };
  const fixed = new Set([...start, headStart, ...setup, ...cutHeader, ...end]);
  let burning = false;
  let cuts = 0;
  let focus: number | undefined;
  for (const line of gcode.split("\n")) {
    if (!line || line.startsWith("#")) {
      if (/[GM]\d+\s*[XYZSF]/.test(line)) refuse(line, "a command inside a comment");
      continue;
    }
    if (fixed.has(line)) { burning = false; continue; }
    const height = line.match(/^G0Z([\d.]+)$/);
    if (height) {
      focus = Number(height[1]);
      if (Math.abs(focus - (distance - focusGap)) > slack) refuse(line, "wrong focus height");
      continue;
    }
    const move = line.match(/^G([01])X([\d.]+)Y([\d.]+)(?:S(\d+)F([\d.]+))?$/);
    if (!move) return refuse(line, "an unexpected command");
    const [x, y] = [Number(move[2]), Number(move[3])];
    if (!(x >= left - slack && x <= right + slack && y >= top - slack && y <= bottom + slack)) refuse(line, "a move outside the design");
    if (move[1] === "0") {
      if (move[4]) refuse(line, "power on a travel move");
      burning = false;
      continue;
    }
    if (focus === undefined) refuse(line, "a cut before focusing");
    if (move[4]) {
      if (Number(move[4]) !== Math.round(settings.powerPercent * 10)) refuse(line, "wrong power");
      if (Math.abs(Number(move[5]) - settings.speedMmS * 60) > 0.01) refuse(line, "wrong speed");
      burning = true;
    }
    if (!burning) refuse(line, "a cut without its power and speed");
    cuts++;
  }
  if (!cuts) throw new Error("The job has nothing to cut.");
  if (!gcode.endsWith(`${end.join("\n")}\n`)) throw new Error("The job doesn't end with the beam off.");
}

const length = (lines: Point[][]) => lines.reduce((sum, line) =>
  sum + line.slice(1).reduce((part, p, i) => part + Math.hypot(p[0] - line[i]![0], p[1] - line[i]![1]), 0), 0);

export function describeJob(lines: Point[][], settings: Settings) {
  const { left, top, right, bottom } = boxOf(lines);
  const mm = (value: number) => Number(value.toFixed(1));
  const cutMm = length(lines) * settings.passes;
  return {
    placementMm: { left: mm(left), top: mm(top), right: mm(right), bottom: mm(bottom) },
    sizeMm: { width: mm(right - left), height: mm(bottom - top) },
    lines: lines.length, cutLengthMm: Math.round(cutMm), atLeastSeconds: Math.ceil(cutMm / settings.speedMmS), ...settings
  };
}

/** A picture of the bed with the cuts on it, for the user to check before anything is sent. */
export function previewSvg(lines: Point[][]): string {
  const d = lines.map(line => `M${line.map(([x, y]) => `${round(x)} ${round(y)}`).join("L")}`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${bed.width}mm" height="${bed.height}mm" viewBox="0 0 ${bed.width} ${bed.height}">` +
    `<rect width="${bed.width}" height="${bed.height}" fill="#f4f4f4" stroke="#888"/>` +
    `<path d="${d}" fill="none" stroke="#d00" stroke-width="0.4"/></svg>\n`;
}
