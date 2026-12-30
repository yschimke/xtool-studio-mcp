/**
 * Turns lines on the bed into a job for an xTool M2 with the 20W blue laser. Nothing here talks to the laser.
 *
 * Every command comes from a real 20W cut. Engraving reuses them: closely spaced lines, with the beam off (S0) while the
 * head gets up to speed. xTool Studio may engrave differently, and engraving this way hasn't been tried on a real M2.
 * The 10W and 40W heads, the rotary tool and the riser use other settings and aren't supported.
 */
import svgpath from "svgpath";

export type Point = [x: number, y: number];
export type Box = { left: number; top: number; right: number; bottom: number };
export type Settings = { powerPercent: number; speedMmS: number; passes: number };
export type Kind = "engrave" | "score" | "cut";
/** One step of a job. The beam is on along each of `lines`. `rows` marks engraving, whose lines are horizontal rows. */
export type Operation = { kind: Kind; lines: Point[][]; rows?: boolean; settings: Settings };
/** What the fitted head's own calibration file says about where its beam lands. */
export type Calibration = { offsetX: number; offsetY: number; maxDistance: number };

export const bed = { width: 432, height: 339 };
/** How far the head travels. */
export const travel = { x: 426, y: 320 };
/** Where the beam can always land, whatever the head's calibration. */
export const reach: Box = { left: 6, top: 16, right: 420, bottom: 323 };
const laserWatts = 20;
/** Distance between the focus sensor's reading and the height the head works at. */
const focusGap = 5.7;
/** Fixed distance from the head's position to its beam, before calibration. */
const headOffsetY = 9.8;
/** How far a line may stray from the true curve. */
const tolerance = 0.02;
const maxPoints = 400_000;
/** Longest total outline in one job. It bounds the work of finding retraced lines, and takes over half an hour even at 100 mm/s. */
const maxOutlineMm = 200_000;
/** mm/s², from the cut's `M32 X1000Y1000`, which is read here as its acceleration. */
const acceleration = 1000;
/** Speed of travel moves, from the cut's `G0 X0 Y0 U0 F7200`. */
const travelMmS = 120;

export function flatten(d: string): Point[][] {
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

export const isClosed = (line: Point[]) => {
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

/** Each line with the number of closed outlines around it. */
function depths(lines: Point[][]) {
  if (lines.length > 2000 || lines.reduce((sum, line) => sum + line.length, 0) > 200_000) {
    throw new Error("The design has too many lines to cut or score this way. Simplify it.");
  }
  return lines.map(line => ({
    line, depth: lines.filter(other => other !== line && isClosed(other) && contains(other, line[0]!)).length
  }));
}

/** Keep holes before the outline around them when they are in different cuts, splitting a cut where that needs it. */
export function orderCuts(cuts: Operation[]): Operation[] {
  if (cuts.length < 2) return cuts;
  const depth = new Map(depths(allLines(cuts)).map(({ line, depth }) => [line, depth]));
  const levels = [...new Set(depth.values())].sort((a, b) => b - a);
  const ordered: { from: Operation; lines: Point[][] }[] = [];
  for (const level of levels) for (const from of cuts) {
    const lines = from.lines.filter(line => depth.get(line) === level);
    const last = ordered[ordered.length - 1];
    if (last?.from === from) last.lines.push(...lines);
    else if (lines.length) ordered.push({ from, lines });
  }
  return ordered.map(({ from, lines }) => ({ ...from, lines }));
}

/** Cut holes before the outline around them, so nothing moves before its holes are done. */
export function order(lines: Point[][]): Point[][] {
  const left = depths(lines);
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

export const allLines = (job: Operation[]) => job.flatMap(({ lines }) => lines);

export const shift = (lines: Point[][], dx: number, dy: number) => lines.map(line => line.map(([x, y]): Point => [x + dx, y + dy]));

export function checkSize(job: Operation[]) {
  const lines = allLines(job);
  if (!lines.length) throw new Error("The job has nothing to cut or engrave.");
  const points = job.reduce((sum, { lines, settings }) => sum + settings.passes * lines.reduce((n, line) => n + line.length, 0), 0);
  if (points > maxPoints) throw new Error("The job is too detailed to send this way. Use wider line spacing, or a smaller or simpler design.");
  if (lines.some(line => line.some(point => !point.every(Number.isFinite)))) throw new Error("The design has an invalid coordinate.");
  const outlineMm = job.filter(({ rows }) => !rows).flatMap(({ lines }) => lines).reduce((sum, line) =>
    sum + line.slice(1).reduce((n, [x, y], i) => n + Math.hypot(x - line[i]![0], y - line[i]![1]), 0), 0);
  if (outlineMm > maxOutlineMm) throw new Error("The job's outlines add up to more than 200 m, which is too long to send this way. Use a simpler design, or fill it instead.");
}

const joules = ({ powerPercent, speedMmS, passes }: Settings) => laserWatts * powerPercent / 100 / speedMmS * passes;

/** The most times any stretch of these lines is burned in one pass, such as an edge two shapes share. Mere crossings don't count. */
function mostRepeats(lines: Point[][]): number {
  const [step, cell, stretch] = [0.1, 0.2, 4];
  const visits = new Map<string, number>();
  let most = 1;
  for (const line of lines) {
    let last = "";
    let recent: number[] = [];
    line.slice(1).forEach((b, i) => {
      const a = line[i]!;
      const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
      for (let n = 0; n <= steps; n++) {
        const at = [0, 1].map(axis => Math.round((a[axis]! + (b[axis]! - a[axis]!) * n / steps) / cell)).join();
        if (at === last) continue;
        last = at;
        const before = visits.get(at) ?? 0;
        visits.set(at, before + 1);
        recent = [...recent.slice(1 - stretch), before];
        if (recent.length === stretch) most = Math.max(most, Math.min(...recent) + 1);
      }
    });
  }
  return most;
}

/** Energy the hardest-hit spot can get per mm of line, counting steps that overlap. In J/mm: the 3 mm plywood cut was 2.5. */
export function peakEnergy(job: Operation[]): number {
  const steps = job.map(({ lines, rows, settings }) => {
    // Give every step some size, as a straight line's box has no width or no height and would overlap nothing.
    const { left, top, right, bottom } = boxOf(lines);
    return {
      box: { left: left - 0.1, top: top - 0.1, right: right + 0.1, bottom: bottom + 0.1 },
      energy: joules(settings) * (rows ? 1 : mostRepeats(lines))
    };
  });
  return Math.max(...steps.map(({ box }) => steps.filter(({ box: other }) => overlaps(box, other)).reduce((sum, { energy }) => sum + energy, 0)));
}

export const overlaps = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
export const within = (inner: Box, outer: Box, slack = 0.01) => inner.left >= outer.left - slack && inner.top >= outer.top - slack &&
  inner.right <= outer.right + slack && inner.bottom <= outer.bottom + slack;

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
const beamHeader = ["M1001 S2P0A150", "M1002 S0P1A1000", "M32 X1000Y1000"];
const start = ["G90", "G0 F3000"];
const headStart = "G0 X0 Y0 U0 F7200";
const end = ["G1 Z0 F1200 S0", "G1 X0 Y0 U0 F18000"];

/** Rows of engraving, joined into sweeps so the head doesn't stop at every gap. */
function sweeps(lines: Point[][], runUp: number): Point[][][] {
  const found: Point[][][] = [];
  for (const line of lines) {
    const sweep = found[found.length - 1];
    const last = sweep?.[sweep.length - 1]?.[1];
    const forward = Math.sign(line[1]![0] - line[0]![0]);
    if (last && last[1] === line[0]![1] && Math.sign(last[0] - sweep![0]![0]![0]) === forward &&
        (line[0]![0] - last[0]) * forward >= 0 && Math.abs(line[0]![0] - last[0]) < 2 * runUp + 10) sweep!.push(line);
    else found.push([line]);
  }
  return found;
}

/** Distance the head needs to reach `speedMmS`. */
export const runUpMm = (speedMmS: number) => speedMmS ** 2 / (2 * acceleration);

export function buildGcode(job: Operation[], calibration: Calibration, distance: number): string {
  if (!(distance > focusGap && distance <= calibration.maxDistance + 0.5)) {
    throw new Error(`The laser measured ${distance} mm to the surface, which is outside its working range.`);
  }
  const box = boxOf(allLines(job));
  const out = [
    ...start, "", "# JS002 HEAD", headStart, '# WorkingInfo={"head":4}', '# WorkingInfo={"proc_mode":[1]}',
    `# WorkingInfo={"thickness":${(calibration.maxDistance - distance).toFixed(1)}}`,
    `# WorkingInfo={"process_bbox":[${[box.left, box.top, box.right, box.bottom].map(round).join(",")}]}`,
    `# WorkingInfo={"max_power":${round(Math.max(...job.map(({ settings }) => settings.powerPercent)))}}`,
    `# WorkingInfo={"min_speed":${round(Math.min(...job.map(({ settings }) => settings.speedMmS)))}}`,
    ...setup, "", "# JS002 VECTOR HEAD", "# motion_start", ...beamHeader
  ];
  let focused = false;
  const travelTo = (to: string) => {
    out.push(`G0${to}`);
    if (!focused) out.push(`G0Z${round(distance - focusGap)}`, `G0${to}`);
    focused = true;
  };
  for (const { lines, rows, settings } of job) {
    const power = Math.round(settings.powerPercent * 10);
    const feed = `F${round(settings.speedMmS * 60)}`;
    const at = (point: Point) => headPosition(point, calibration);
    const text = ([x, y]: Point) => `X${round(x)}Y${round(y)}`;
    out.push("", `# blockConfig={"powerFactor": ${power / 1000}, "isVector": true} `);
    for (let pass = 0; pass < settings.passes; pass++) {
      if (!rows) {
        for (const line of lines) {
          const [first, ...rest] = line.map(point => text(at(point)));
          travelTo(first!);
          rest.forEach((to, i) => out.push(`G1${to}${i ? "" : `S${power}${feed}`}`));
        }
        continue;
      }
      const runUp = runUpMm(settings.speedMmS);
      for (const sweep of sweeps(lines, runUp)) {
        const [from, to] = [at(sweep[0]![0]!), at(sweep[sweep.length - 1]![1]!)];
        const forward = Math.sign(to[0] - from[0]);
        const extend = ([x, y]: Point, by: number): Point => [Math.min(travel.x, Math.max(0, x + by * forward)), y];
        travelTo(text(extend(from, -runUp)));
        for (const [a, b] of sweep) out.push(`G1${text(at(a!))}S0${feed}`, `G1${text(at(b!))}S${power}${feed}`);
        out.push(`G1${text(extend(to, runUp))}S0${feed}`);
      }
    }
  }
  out.push("# JS002 END", ...end, "");
  return out.join("\n");
}

/** Re-read a finished job as the laser would, and refuse it if the beam could go anywhere or do anything not asked for. */
export function checkGcode(gcode: string, job: Operation[], calibration: Calibration, distance: number): void {
  const slack = 0.002;
  const steps = job.map(({ lines, settings }) => {
    const box = boxOf(lines);
    const [left, top] = headPosition([box.left, box.top], calibration);
    const [right, bottom] = headPosition([box.right, box.bottom], calibration);
    if (left < 0 || top < 0 || right > travel.x || bottom > travel.y) {
      throw new Error("The design reaches past where the beam can go. Move it further onto the bed.");
    }
    return {
      left, top, right, bottom, power: Math.round(settings.powerPercent * 10), feed: settings.speedMmS * 60,
      expected: length(lines) * settings.passes, burned: 0
    };
  });
  const refuse = (line: string, why: string) => { throw new Error(`The job failed its safety check: ${why} (${line}). Nothing was sent.`); };
  const fixed = new Set([...start, headStart, ...setup, ...beamHeader, ...end]);
  let step = -1;
  let burning: number | undefined;
  let at: Point | undefined;
  let focus: number | undefined;
  for (const line of gcode.split("\n")) {
    if (!line || line.startsWith("#")) {
      if (/[GM]\d+\s*[XYZSF]/.test(line)) refuse(line, "a command inside a comment");
      if (line.startsWith("# blockConfig")) { step++; burning = undefined; }
      continue;
    }
    if (fixed.has(line)) { burning = at = undefined; continue; }
    const height = line.match(/^G0Z([\d.]+)$/);
    if (height) {
      focus = Number(height[1]);
      if (Math.abs(focus - (distance - focusGap)) > slack) refuse(line, "wrong focus height");
      continue;
    }
    const move = line.match(/^G([01])X([\d.]+)Y([\d.]+)(?:S(\d+)F([\d.]+))?$/);
    const now = steps[step];
    if (!move || !now) return refuse(line, "an unexpected command");
    const to: Point = [Number(move[2]), Number(move[3])];
    if (!(to[0] >= 0 && to[0] <= travel.x && to[1] >= 0 && to[1] <= travel.y)) refuse(line, "a move off the bed");
    if (move[1] === "0") {
      if (move[4]) refuse(line, "power on a travel move");
      burning = undefined;
      at = to;
      continue;
    }
    if (focus === undefined || !at) return refuse(line, "a beam move before focusing");
    if (move[4]) {
      burning = Number(move[4]);
      if (burning && burning !== now.power) refuse(line, "wrong power");
      if (Math.abs(Number(move[5]) - now.feed) > 0.01) refuse(line, "wrong speed");
    }
    if (burning === undefined) return refuse(line, "a beam move without its power and speed");
    if (burning) {
      for (const [x, y] of [at, to]) {
        if (!(x >= now.left - slack && x <= now.right + slack && y >= now.top - slack && y <= now.bottom + slack)) refuse(line, "burning outside the design");
      }
      now.burned += Math.hypot(to[0] - at[0], to[1] - at[1]);
    }
    at = to;
  }
  if (step + 1 !== steps.length) throw new Error("The job failed its safety check: a step is missing or repeated. Nothing was sent.");
  for (const { burned, expected } of steps) {
    // Each point is rounded to 0.001 mm, so allow for that and no more.
    if (!(burned > 0) || Math.abs(burned - expected) > 0.05 + expected * 0.02) {
      throw new Error("The job failed its safety check: it burns more or less than planned. Nothing was sent.");
    }
  }
  if (!gcode.endsWith(`${end.join("\n")}\n`)) throw new Error("The job doesn't end with the beam off.");
}

/** Seconds a move takes from standstill to standstill. */
const moveSeconds = (mm: number, speed: number) =>
  mm < speed ** 2 / acceleration ? 2 * Math.sqrt(mm / acceleration) : mm / speed + speed / acceleration;

/** Roughly how long a job takes. Curves are treated as one move, as the head doesn't stop within them. */
export function estimateSeconds(gcode: string): number {
  let at: Point = [0, 0];
  let speed = travelMmS;
  let run = 0;
  let seconds = 5; // focusing, and returning at the end
  const stop = () => { seconds += moveSeconds(run, speed); run = 0; };
  for (const line of gcode.split("\n")) {
    const move = line.match(/^G([01])X([\d.]+)Y([\d.]+)(?:S\d+F([\d.]+))?$/);
    if (!move) continue;
    const to: Point = [Number(move[2]), Number(move[3])];
    const next = move[1] === "0" ? travelMmS : move[4] ? Number(move[4]) / 60 : speed;
    if (next !== speed || move[1] === "0") stop();
    speed = next;
    run += Math.hypot(to[0] - at[0], to[1] - at[1]);
    at = to;
  }
  stop();
  return Math.ceil(seconds);
}

const length = (lines: Point[][]) => lines.reduce((sum, line) =>
  sum + line.slice(1).reduce((part, p, i) => part + Math.hypot(p[0] - line[i]![0], p[1] - line[i]![1]), 0), 0);

const mm = (value: number) => Number(value.toFixed(1));

export function describeJob(job: Operation[]) {
  const { left, top, right, bottom } = boxOf(allLines(job));
  return {
    placementMm: { left: mm(left), top: mm(top), right: mm(right), bottom: mm(bottom) },
    sizeMm: { width: mm(right - left), height: mm(bottom - top) },
    steps: job.map(({ kind, lines, settings }) => ({ kind, ...settings, lines: lines.length, burnLengthMm: Math.round(length(lines) * settings.passes) }))
  };
}

const colors: Record<Kind, string> = { engrave: "#333", score: "#06c", cut: "#d00" };

/** A picture of the bed with the job on it, for the user to check before anything is sent. */
export function previewSvg(job: Operation[], { material, used = [] }: { material?: Box; used?: Box[] } = {}): string {
  const rect = (box: Box, style: string) => `<rect x="${round(box.left)}" y="${round(box.top)}" width="${round(box.right - box.left)}" height="${round(box.bottom - box.top)}" ${style}/>`;
  const steps = job.map(({ kind, lines, rows }) => {
    const d = lines.map(line => `M${line.map(([x, y]) => `${round(x)} ${round(y)}`).join("L")}`).join("");
    return `<path d="${d}" fill="none" stroke="${colors[kind]}" stroke-width="${rows ? 0.12 : 0.4}"/>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${bed.width}mm" height="${bed.height}mm" viewBox="0 0 ${bed.width} ${bed.height}">` +
    `<rect width="${bed.width}" height="${bed.height}" fill="#f4f4f4" stroke="#888"/>` +
    (material ? rect(material, 'fill="#ecd9b0" stroke="#963" stroke-width="0.5"') : "") +
    used.map(box => rect(box, 'fill="#999" fill-opacity="0.4" stroke="#666" stroke-width="0.3" stroke-dasharray="2 1"')).join("") +
    `${steps.join("")}</svg>\n`;
}
