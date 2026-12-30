/** Works out where a point on the M2's bed appears in a photo from its overhead camera. Nothing here talks to the laser. */
import { record } from "./m2-direct.js";
import type { Point } from "./m2-job.js";

export type Camera = {
  width: number; height: number; fx: number; fy: number; cx: number; cy: number;
  k: [number, number, number, number, number, number]; p: [number, number]; rotation: number[][]; offset: number[]; bedZ: number;
};

/** Combine the camera's lens settings with the position stored in the fitted head's `global_calib.json`. */
export function readCamera(lens: Record<string, unknown>, position: Record<string, unknown>): Camera {
  const placed = record(position.once_calib);
  const n = (name: string) => Number(lens[name]);
  const column = (value: unknown) => (value as number[][]).map(row => Number(row[0]));
  const [x, y, z] = column(placed.camera_rvec) as [number, number, number];
  const angle = Math.hypot(x, y, z) || 1e-12;
  const [a, b, c] = [x / angle, y / angle, z / angle];
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  const t = 1 - cos;
  const camera: Camera = {
    width: n("image_width"), height: n("image_height"), fx: n("fx"), fy: n("fy"), cx: n("cx"), cy: n("cy"),
    k: [n("k1"), n("k2"), n("k3"), n("k4"), n("k5"), n("k6")], p: [n("p1"), n("p2")],
    rotation: [
      [t * a * a + cos, t * a * b - sin * c, t * a * c + sin * b],
      [t * a * b + sin * c, t * b * b + cos, t * b * c - sin * a],
      [t * a * c - sin * b, t * b * c + sin * a, t * c * c + cos]
    ],
    offset: column(placed.camera_tvec), bedZ: Number(placed.z)
  };
  if (![...Object.values(camera).flat(2)].every(Number.isFinite)) throw new Error("The laser's camera has no usable calibration.");
  return camera;
}

/** Pixel in the full-size photo for a point on the bed, or on material `heightMm` above it. */
export function toPhoto(camera: Camera, [bedX, bedY]: Point, heightMm = 0): Point {
  const from = [bedX, bedY, camera.bedZ - heightMm];
  const [X, Y, Z] = camera.rotation.map((row, i) => row.reduce((sum, value, j) => sum + value * from[j]!, camera.offset[i]!)) as [number, number, number];
  const [x, y] = [X / Z, Y / Z];
  const r2 = x * x + y * y;
  const [k1, k2, k3, k4, k5, k6] = camera.k;
  const [p1, p2] = camera.p;
  const scale = (1 + r2 * (k1 + r2 * (k2 + r2 * k3))) / (1 + r2 * (k4 + r2 * (k5 + r2 * k6)));
  return [
    camera.fx * (x * scale + 2 * p1 * x * y + p2 * (r2 + 2 * x * x)) + camera.cx,
    camera.fy * (y * scale + p1 * (r2 + 2 * y * y) + 2 * p2 * x * y) + camera.cy
  ];
}

/** The photo with a job's lines drawn where they will land. */
export function overlaySvg(photo: Buffer, camera: Camera, lines: Point[][], heightMm: number): string {
  // Short steps, because a straight line on the bed is slightly curved in the photo.
  const d = lines.map(line => {
    const points = line.flatMap((point, i): Point[] => {
      if (!i) return [point];
      const from = line[i - 1]!;
      const steps = Math.max(1, Math.ceil(Math.hypot(point[0] - from[0], point[1] - from[1]) / 5));
      return Array.from({ length: steps }, (_, s): Point =>
        [from[0] + (point[0] - from[0]) * (s + 1) / steps, from[1] + (point[1] - from[1]) * (s + 1) / steps]);
    });
    return `M${points.map(point => toPhoto(camera, point, heightMm).map(v => v.toFixed(1)).join(" ")).join("L")}`;
  }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${camera.width} ${camera.height}">` +
    `<image width="${camera.width}" height="${camera.height}" href="data:image/jpeg;base64,${photo.toString("base64")}"/>` +
    `<path d="${d}" fill="none" stroke="#f0f" stroke-width="6"/></svg>\n`;
}
