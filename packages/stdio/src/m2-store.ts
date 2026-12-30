/** What this server remembers about jobs, sheets and materials, in files beside the pairing. Nothing here talks to the laser. */
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { storeFolder, type M2Options } from "./m2-direct.js";
import { allLines, boxOf, overlaps, reach, within, type Box, type Kind, type Operation, type Point, type Settings } from "./m2-job.js";

export type Material = {
  name: string; thicknessMm: number; widthMm: number; heightMm: number;
  /** Where its top-left corner is on the bed. */
  leftMm: number; topMm: number;
  /** A name for this particular piece, so later jobs can avoid what earlier ones used. */
  sheet?: string;
};

export const materialBox = ({ leftMm, topMm, widthMm, heightMm }: Material): Box =>
  ({ left: leftMm, top: topMm, right: leftMm + widthMm, bottom: topMm + heightMm });

export type Job = {
  id: string; name: string; host: string; material: Material; estimatedSeconds: number; loadedAt: string;
  /** Measured height of the material's surface above the base plate. */
  surfaceMm?: number;
  /** Finished jobs on the laser's own counter when this one was loaded. */
  jobsDone?: number;
  startedAt?: string; endedAt?: string; outcome?: string; tookSeconds?: number;
  steps: ({ kind: Kind } & Settings)[];
  /** Outline of the job, from the sheet's corner. */
  area: Box;
};

const keep = 100;
const jobsFolder = (options: M2Options) => join(storeFolder(options), "m2-jobs");
const settingsFile = (options: M2Options) => join(storeFolder(options), "m2-materials.json");

async function writeJson(path: string, value: unknown) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function readJson<T>(path: string, missing: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return missing;
    throw new Error(`Could not read ${path}.`);
  }
}

/** A lock is renewed every minute while it is held, so one this old was left behind, even if another program now has its process ID. */
const lockMinutes = 10;
const free = "free";

/** Whether this lock was given up, or the program that made it has gone or stopped renewing it. */
async function isFree(path: string): Promise<boolean> {
  try {
    const [owner, { mtimeMs }] = [await readFile(path, "utf8"), await stat(path)];
    if (owner === free || Date.now() - mtimeMs > lockMinutes * 60_000) return true;
    // An empty file is a lock that is being made or given up right now.
    if (!owner) return false;
    process.kill(parseInt(owner), 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * Run something that moves this laser or gives it a job, unless this or another server on this computer already is.
 *
 * Locks are numbered files, and the highest number is the one that counts. It is never deleted, only marked free, so two
 * programs that find an old lock can't clear each other's new one: both try to make the next number, and one fails.
 */
export async function withLaserLock<Result>(host: string, options: M2Options, task: () => Promise<Result>): Promise<Result> {
  const folder = storeFolder(options);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const prefix = `m2-busy-${host.replace(/[^\w.-]/g, "_")}.lock-`;
  const pathOf = (number: number) => join(folder, `${prefix}${number}`);
  const numbers = async () => (await readdir(folder)).filter(name => name.startsWith(prefix)).map(name => Number(name.slice(prefix.length)))
    .filter(Number.isSafeInteger).sort((a, b) => b - a);
  const busy = (number: number) =>
    new Error(`The laser is already being given a job or photographed. Wait for that to end, then check with m2_status. If nothing is using it, delete ${pathOf(number)}.`);

  const [last = 0] = await numbers();
  if (last && !await isFree(pathOf(last))) throw busy(last);
  const mine = last + 1;
  await writeFile(pathOf(mine), String(process.pid), { flag: "wx", mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
    throw error.code === "EEXIST" ? busy(mine) : error;
  });
  // Others may have come and gone since the first look, and tidied away the number just made.
  const [highest = mine, ...older] = await numbers();
  if (highest !== mine) {
    await rm(pathOf(mine), { force: true });
    throw busy(highest);
  }
  await Promise.all(older.map(number => rm(pathOf(number), { force: true })));

  const renewal = setInterval(() => { const now = new Date(); utimes(pathOf(mine), now, now).catch(() => {}); }, 60_000);
  renewal.unref();
  try {
    return await task();
  } finally {
    clearInterval(renewal);
    await writeFile(pathOf(mine), free, { mode: 0o600 });
  }
}

/** Every remembered job, newest first. */
export async function listJobs(options: M2Options): Promise<Job[]> {
  const folder = jobsFolder(options);
  const files = await readdir(folder).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; });
  const jobs = await Promise.all(files.filter(file => /^[\da-f-]{36}\.json$/.test(file)).map(file => readJson<Job | undefined>(join(folder, file), undefined)));
  return jobs.filter(job => job !== undefined).sort((a, b) => b.loadedAt.localeCompare(a.loadedAt));
}

export async function saveJob(
  { job, ...about }: Pick<Job, "name" | "host" | "material" | "estimatedSeconds" | "jobsDone" | "surfaceMm"> & { job: Operation[] }, options: M2Options
): Promise<string> {
  const folder = jobsFolder(options);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  const { left, top, right, bottom } = boxOf(allLines(job));
  const { leftMm, topMm } = about.material;
  const saved: Job = {
    id, ...about, loadedAt: new Date().toISOString(), steps: job.map(({ kind, settings }) => ({ kind, ...settings })),
    area: { left: left - leftMm, top: top - topMm, right: right - leftMm, bottom: bottom - topMm }
  };
  await writeJson(join(folder, `${id}.lines.json`), job);
  await writeJson(join(folder, `${id}.json`), saved);
  // Named sheets are kept for longer than their drawings, so their used areas aren't forgotten.
  for (const old of (await listJobs(options)).slice(keep)) {
    await rm(join(folder, `${old.id}.lines.json`), { force: true });
    if (!old.material.sheet) await rm(join(folder, `${old.id}.json`), { force: true });
  }
  return id;
}

export const updateJob = (job: Job, options: M2Options) => writeJson(join(jobsFolder(options), `${job.id}.json`), job);

export async function readJob(id: string, options: M2Options): Promise<{ name: string; job: Operation[] }> {
  if (!/^[\da-f-]{36}$/.test(id)) throw new Error("That isn't a job ID.");
  const about = await readJson<Job | undefined>(join(jobsFolder(options), `${id}.json`), undefined);
  const job = await readJson<Operation[] | undefined>(join(jobsFolder(options), `${id}.lines.json`), undefined);
  if (!about || !job) throw new Error("That job isn't remembered. Use m2_job_history to list the ones that are.");
  return { name: about.name, job };
}

/** Where a job landed, in bed coordinates. */
export const markedArea = ({ area, material: { leftMm, topMm } }: Job): Box =>
  ({ left: area.left + leftMm, top: area.top + topMm, right: area.right + leftMm, bottom: area.bottom + topMm });

/** The last job loaded on this laser, unless it is already known to be over. */
export async function openJob(host: string, options: M2Options): Promise<Job | undefined> {
  const [latest] = (await listJobs(options)).filter(job => job.host === host);
  return latest?.outcome ? undefined : latest;
}

const sameSheet = (a: string | undefined, b: string | undefined) => a !== undefined && a.trim().toLowerCase() === b?.trim().toLowerCase();

/** Areas of this sheet that earlier jobs used, in bed coordinates. Only a job known never to have started is left out. */
export async function usedAreas(material: Material, options: M2Options): Promise<Box[]> {
  if (!material.sheet) return [];
  return (await listJobs(options)).filter(job => sameSheet(material.sheet, job.material.sheet) && job.outcome !== "never started")
    .map(({ area }) => ({
      left: area.left + material.leftMm, top: area.top + material.topMm, right: area.right + material.leftMm, bottom: area.bottom + material.topMm
    }));
}

/** The free spot closest to a corner of the material, filling along its top or bottom edge first. */
export async function findSpot(
  { material, widthMm, heightMm, marginMm, corner, avoid }: {
    material: Material; widthMm: number; heightMm: number; marginMm: number;
    corner: "top-left" | "top-right" | "bottom-left" | "bottom-right"; avoid: { leftMm: number; topMm: number; widthMm: number; heightMm: number }[];
  }, options: M2Options
) {
  const sheet = materialBox(material);
  const used = [...await usedAreas(material, options), ...avoid.map(({ leftMm, topMm, widthMm: w, heightMm: h }) => ({
    left: sheet.left + leftMm, top: sheet.top + topMm, right: sheet.left + leftMm + w, bottom: sheet.top + topMm + h
  }))].map(({ left, top, right, bottom }) => ({ left: left - marginMm, top: top - marginMm, right: right + marginMm, bottom: bottom + marginMm }));
  const inside = {
    left: Math.max(sheet.left + marginMm, reach.left), top: Math.max(sheet.top + marginMm, reach.top),
    right: Math.min(sheet.right - marginMm, reach.right), bottom: Math.min(sheet.bottom - marginMm, reach.bottom)
  };
  const [fromRight, fromBottom] = [corner.endsWith("right"), corner.startsWith("bottom")];
  // The nearest free spot always touches the edge of the material or of a used area, so only those places need trying.
  const places = (size: number, start: number, end: number, edges: Point[], fromEnd: boolean) =>
    [...new Set([start, end - size, ...edges.flatMap(([low, high]) => [high, low - size])])]
      .filter(at => at >= start && at + size <= end + 1e-9).sort((a, b) => fromEnd ? b - a : a - b);
  const across = places(widthMm, inside.left, inside.right, used.map(({ left, right }) => [left, right]), fromRight);
  const down = places(heightMm, inside.top, inside.bottom, used.map(({ top, bottom }) => [top, bottom]), fromBottom);
  for (const top of down) for (const left of across) {
    const box = { left, top, right: left + widthMm, bottom: top + heightMm };
    if (within(box, inside) && !used.some(area => overlaps(area, box))) {
      return { found: true, leftMm: Number(left.toFixed(2)), topMm: Number(top.toFixed(2)), areasAvoided: used.length };
    }
  }
  return { found: false, areasAvoided: used.length, note: "There is no free space that size within the laser's reach on this material." };
}

export type Saved = { material: string; thicknessMm: number; kind: Kind; note?: string; savedAt: string } & Settings;

export const listSettings = (options: M2Options) => readJson<Saved[]>(settingsFile(options), []);

let saving: Promise<unknown> = Promise.resolve();

/** Remember settings that worked, replacing any for the same material, thickness and kind of step. One at a time, so none are lost. */
export function saveSettings(entry: Omit<Saved, "savedAt">, options: M2Options) {
  const result = saving.then(() => addSettings(entry, options));
  saving = result.catch(() => undefined);
  return result;
}

async function addSettings(entry: Omit<Saved, "savedAt">, options: M2Options) {
  await mkdir(storeFolder(options), { recursive: true, mode: 0o700 });
  const same = (other: Saved) => other.material.trim().toLowerCase() === entry.material.trim().toLowerCase() &&
    other.thicknessMm === entry.thicknessMm && other.kind === entry.kind;
  const all = await listSettings(options);
  const saved = { ...entry, savedAt: new Date().toISOString() };
  await writeJson(settingsFile(options), [...all.filter(other => !same(other)), saved]);
  return { saved, replaced: all.find(same) ?? null };
}
