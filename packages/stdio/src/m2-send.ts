/**
 * Loads a job onto a paired xTool M2. The laser then waits: only a person pressing its button starts the job.
 *
 * Safety: `actions` is the complete list of what this can ask the laser to do besides reading. There is no start command,
 * and none should be added. The sequence matches what xTool Studio 1.11.9 was seen sending to an M2 with a 20W head.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type WebSocket from "ws";
import {
  encodePayload, M2Connection, openSocket, record, splitFrames, withPairedLaser, type M2Options, type PairedLaser
} from "./m2-direct.js";
import { overlaySvg, readCamera, type Camera } from "./m2-camera.js";
import {
  bed, buildGcode, checkGcode, describeJob, headPosition, placeSvg, previewSvg, readCalibration,
  type Calibration, type Point, type Settings
} from "./m2-job.js";
import { toMp4, type VideoChunk } from "./mp4.js";

const actions = {
  move: ["POST", "/v1/project/control/absolute-move"],
  raiseHead: ["POST", "/v1/project/control/home"],
  measure: ["POST", "/v1/project/measure/execute"],
  endMeasure: ["POST", "/v1/project/measure/control"],
  offerFile: ["PUT", "/v1/filetransfer/upload"],
  requestFile: ["PUT", "/v1/filetransfer/download"],
  finishFile: ["PUT", "/v1/filetransfer/finish"],
  loadJob: ["PUT", "/v1/project/process/parameter"],
  control: ["POST", "/v1/project/device/control"],
  photo: ["POST", "/v1/platform/camera/snap"],
  video: ["POST", "/v1/platform/camera/live"]
} as const;

const checks = { pallet: "/v1/project/peripheral/pallet", lens: "/v1/platform/camera/calibration/params", position: "/v1/project/device/coordinate" } as const;

const moveDone = "/v1/project/device/move/finish";
const homeDone = "/v1/project/device/go-home/result";
const measureDone = "/v1/project/device/measure";
const fileDone = "/v1/filetransfer/finish";

const fileFrame = 33;
const videoFrame = 34;
const jsonFrame = 4;
const packetBytes = 65536;
const windowBytes = 5 * 1024 * 1024;
const maxVideoBytes = 500 * 1024 * 1024;
const md5 = (data: Buffer) => createHash("md5").update(data).digest("hex");

class JobConnection extends M2Connection {
  private readonly events = new Set<(name: string, data: Record<string, unknown>) => void>();
  private files: WebSocket | undefined;
  private channel = 0;

  constructor(private readonly paired: PairedLaser) {
    super(paired.socket, paired.fingerprint);
  }

  protected override receive(message: Record<string, unknown>) {
    super.receive(message);
    if (message.type === "response") return;
    // The M2 announces finished actions as a list of notices, each with its own name.
    for (const data of Array.isArray(message.data) ? message.data.map(record) : [record(message.data)]) {
      for (const listener of this.events) {
        if (typeof message.url === "string") listener(message.url, data);
        if (typeof data.name === "string") listener(data.name, data);
      }
    }
  }

  private async act(name: keyof typeof actions, data: Record<string, unknown> = {}, params: Record<string, unknown> = {}) {
    const [method, url] = actions[name];
    const reply = await this.request(method, url, data, params, 15000);
    if (reply.code !== 0) throw new Error(`The laser refused ${url} (${reply.code} ${reply.message}).`);
    return reply.data;
  }

  /** Do something and wait for the laser to announce that it finished. */
  private async actUntil(event: string, timeoutMs: number, action: () => Promise<unknown>) {
    let listener: (name: string, data: Record<string, unknown>) => void = () => {};
    let timer: NodeJS.Timeout | undefined;
    const announced = new Promise<Record<string, unknown>>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("The laser did not report that it finished moving.")), timeoutMs);
      listener = (name, data) => { if (name === event) resolve(data); };
      this.events.add(listener);
    });
    announced.catch(() => {});
    try {
      await action();
      const result = await announced;
      const code = record(result.info).code;
      if (code !== undefined && code !== 0) throw new Error(`The laser reported a problem: ${event} gave ${String(code)}.`);
      return result;
    } finally {
      clearTimeout(timer);
      this.events.delete(listener);
    }
  }

  async state(): Promise<string> {
    const { code, data } = await this.read("running");
    if (code !== 0 || typeof data.state !== "string") throw new Error("The laser did not say what it is doing.");
    if (data.state === "Idle" && (data.motion_status === true || data.homing_status === true)) return "Moving";
    return data.state;
  }

  async requireReady() {
    const state = await this.state();
    if (state === "Sleep") throw new Error("The laser is asleep. Ask the user to wake it at the machine, then try again.");
    if (state !== "Idle") throw new Error(`The laser is not idle (${state}). Nothing more was sent.`);
    const lid = await this.read("lid");
    if (lid.code !== 0 || lid.data.state !== false) throw new Error("The laser's lid is open, or it did not say. Close it and try again.");
  }

  /** The fitted head's own calibration. Refuses any setup whose job format hasn't been seen working. */
  async calibration(): Promise<Calibration> {
    const head = await this.read("head");
    if (head.code !== 0 || head.data.type !== "LASER_BLUE_20W" || typeof head.data.sn !== "string") {
      throw new Error(`Only the 20W blue laser is supported. The laser reports ${String(head.data.type ?? "no head")}.`);
    }
    const pallet = await this.request("GET", checks.pallet, {}, {}, 5000);
    if (pallet.code !== 0 || pallet.data.raiseKit_connected !== false) {
      throw new Error("The riser is attached, or the laser did not say. Only the flat bed is supported.");
    }
    const file = await this.download(3, `${head.data.sn}/calib.json`);
    return readCalibration(record(JSON.parse(file.toString("utf8"))));
  }

  async moveTo([x, y]: Point) {
    // Asking the head to go where it already is fails with -2. It returns to the corner by itself after measuring.
    const at = await this.request("GET", checks.position, {}, {}, 5000);
    if (at.code === 0 && Math.hypot(Number(at.data.x) - x, Number(at.data.y) - y) < 0.01 && Math.abs(Number(at.data.z)) < 0.01) return;
    await this.actUntil(moveDone, 60000, () => this.act("move", { coor: { x, y, z: 0 }, speed: 6000 }));
  }

  /** Move over a point with the beam off, and measure the distance down to it. */
  async distanceAt(point: Point): Promise<number> {
    await this.moveTo(point);
    await this.actUntil(homeDone, 30000, () => this.act("raiseHead", {}, { axis: "Z" }));
    // Studio waits 0.4 seconds here.
    await delay(500);
    let result: Record<string, unknown>;
    try {
      result = await this.actUntil(measureDone, 60000, () => this.act("measure", {
        measurement: { axis: "Z", retPos: 0, retSpeed: 35 }, finish: { action: "NONE" }
      }));
    } finally {
      await this.act("endMeasure", { enable: false });
    }
    const info = record(result.info ?? result);
    if (info.code !== 0 || typeof info.distance !== "number") throw new Error("The laser could not measure the surface there.");
    for (let tries = 0; (await this.state()) !== "Idle"; tries++) {
      if (tries > 40) throw new Error("The laser head did not stop moving.");
      await delay(250);
    }
    return Math.floor(info.distance * 1000) / 1000;
  }

  private async fileSocket(): Promise<WebSocket> {
    const { host, port, id, fingerprint } = this.paired;
    this.files ??= (await openSocket(host, port, id, "file_stream", fingerprint)).socket;
    return this.files;
  }

  /** Pass each file frame for `channel` to `handle` until it returns true. */
  private async transfer(channel: number, begin: (socket: WebSocket) => Promise<void> | void,
    handle: (socket: WebSocket, payload: Buffer) => boolean, onJson: (message: Record<string, unknown>) => boolean) {
    const socket = await this.fileSocket();
    let buffer: Buffer = Buffer.alloc(0);
    let stop: (error?: Error) => void = () => {};
    const done = new Promise<void>((resolve, reject) => { stop = error => error ? reject(error) : resolve(); });
    done.catch(() => {});
    const timer = setTimeout(() => stop(new Error("The file transfer with the laser timed out.")), 60000);
    const closed = () => stop(new Error("The laser closed the file connection."));
    const received = (data: WebSocket.RawData) => {
      try {
        const { frames, rest } = splitFrames(Buffer.concat([buffer, data as Buffer]));
        buffer = Buffer.from(rest);
        for (const { type, payload } of frames) {
          if (type === fileFrame && payload[1] === channel && handle(socket, payload)) stop();
          if (type === jsonFrame && onJson(record(JSON.parse(payload.toString("utf8"))))) stop();
        }
      } catch (error) {
        stop(error as Error);
      }
    };
    const event = (name: string, data: Record<string, unknown>) => {
      try {
        if (name === fileDone && onJson({ data })) stop();
      } catch (error) {
        stop(error as Error);
      }
    };
    socket.on("message", received);
    socket.on("close", closed);
    this.events.add(event);
    try {
      await begin(socket);
      await done;
    } finally {
      clearTimeout(timer);
      socket.off("message", received);
      socket.off("close", closed);
      this.events.delete(event);
    }
  }

  private async download(filetype: number, filename: string): Promise<Buffer> {
    const channel = ++this.channel;
    let file: Buffer = Buffer.alloc(0);
    let received = 0;
    let digest: unknown;
    await this.transfer(channel, async socket => {
      const offer = await this.act("requestFile", { filetype, filename, digesttype: 1, channel, packetsize: packetBytes });
      const size = Number(offer.filesize);
      if (!(size > 0 && size <= windowBytes)) throw new Error(`The laser offered an unexpected size for ${filename}.`);
      digest = offer.digestdata;
      file = Buffer.alloc(size);
      const request = Buffer.alloc(10);
      request.writeUInt8(1, 0);
      request.writeUInt8(channel, 1);
      request.writeUIntBE(size, 7, 3);
      socket.send(encodePayload(fileFrame, request));
    }, (_socket, payload) => {
      if (payload[0] !== 129) return false;
      const at = payload.readUIntBE(2, 5);
      const content = payload.subarray(7);
      if (at + content.length > file.length) throw new Error("The laser sent more than it offered.");
      content.copy(file, at);
      received += content.length;
      return received >= file.length;
    }, () => false);
    if (md5(file) !== digest) throw new Error(`${filename} arrived damaged.`);
    await this.act("finishFile", { code: 0, message: "file transfer finish", channel });
    return file;
  }

  async upload(filename: string, file: Buffer) {
    const channel = ++this.channel;
    let packet = packetBytes;
    let sent = false;
    await this.transfer(channel, async () => {
      const accepted = await this.act("offerFile", {
        filetype: 1, filename, filesize: file.length, digesttype: 1, digestdata: md5(file), channel, packetsize: packetBytes
      });
      const size = Number(accepted.packetsize);
      if (size >= 64 && size < packet) packet = size;
    }, (socket, payload) => {
      if (payload[0] !== 1) return false;
      const from = payload.readUIntBE(2, 5);
      const to = Math.min(file.length, from + payload.readUIntBE(7, 3));
      if (from >= file.length) throw new Error("The laser asked for data past the end of the job.");
      for (let at = from; at < to; at += packet) {
        const head = Buffer.alloc(7);
        head.writeUInt8(129, 0);
        head.writeUInt8(channel, 1);
        head.writeUIntBE(at, 2, 5);
        socket.send(encodePayload(fileFrame, Buffer.concat([head, file.subarray(at, Math.min(to, at + packet))])));
      }
      sent ||= to === file.length;
      return false;
    }, message => {
      const result = message.code === undefined ? record(message.data) : message;
      const about = record(message.data).channel ?? message.channel;
      if (about !== undefined && Number(about) !== channel) return false;
      if (Number(result.code) !== 0) throw new Error("The laser rejected the job file.");
      return sent;
    });
  }

  async load(thickness: number) {
    await this.act("loadJob", {
      taskID: randomUUID(), filetype: "TXT", filename: "gcode.txt", mode: "MOTOR", type: "PROCESS", workhead: "BLUE_20W",
      processMode: "PLANE", thickness, raiseKit: false, smokeFanSpeed: 1000
    });
  }

  async cancel() {
    await this.act("control", {}, { action: "CANCEL" });
  }

  /** A photo of the whole bed, and where bed positions fall in it. */
  async photo(): Promise<{ photo: Buffer; camera: Camera }> {
    const head = await this.read("head");
    const lens = await this.request("GET", checks.lens, {}, { name: "far" }, 5000);
    if (head.code !== 0 || lens.code !== 0) throw new Error("The laser did not give its camera's calibration.");
    const position = await this.download(3, `${String(head.data.sn)}/global_calib.json`);
    const camera = readCamera(record(JSON.parse(String(lens.data.value))), record(JSON.parse(position.toString("utf8"))));
    const { filename } = await this.act("photo", {}, { name: "far", lightType: "both", timeOut: 10000 });
    return { photo: await this.download(5, String(filename)), camera };
  }

  /** Collect live video until `finished` returns true. */
  async film(finished: () => Promise<boolean>): Promise<VideoChunk[]> {
    const { host, port, id, fingerprint } = this.paired;
    const chunks: VideoChunk[] = [];
    let bytes = 0;
    let done = false;
    // The M2 closes a video stream after about a minute, so open another until the job ends.
    while (!done && bytes <= maxVideoBytes) {
      const { socket } = await openSocket(host, port, id, "media_stream", fingerprint);
      const before = bytes;
      let buffer: Buffer = Buffer.alloc(0);
      let closed = false;
      socket.on("close", () => { closed = true; });
      socket.on("message", data => {
        const { frames, rest } = splitFrames(Buffer.concat([buffer, data as Buffer]));
        buffer = Buffer.from(rest);
        for (const { type, payload } of frames) {
          // The first byte is the camera's number.
          if (type !== videoFrame || payload.length < 2 || bytes > maxVideoBytes) continue;
          bytes += payload.length;
          chunks.push({ atMs: performance.now(), data: Buffer.from(payload.subarray(1)) });
        }
      });
      try {
        await this.act("video", {}, { name: "far", action: "start" });
        while (!closed && bytes <= maxVideoBytes && !(done = await finished())) await delay(500);
        if (!closed) await this.act("video", {}, { name: "far", action: "stop" });
      } finally {
        socket.terminate();
      }
      if (!done && bytes === before) throw new Error("The laser stopped sending video.");
    }
    return chunks;
  }

  override close() {
    this.files?.terminate();
    super.close();
  }
}

const connect = (paired: PairedLaser) => new JobConnection(paired);

type Plan = { lines: Point[][]; settings: Settings; svgPath: string; expires: number };
const plans = new Map<string, Plan>();
const planMinutes = 60;

export async function planM2Job(input: Settings & { svgPath: string; leftMm: number; topMm: number; previewPath: string }) {
  const { svgPath, previewPath, leftMm, topMm, operation, powerPercent, speedMmS, passes } = input;
  if (!isAbsolute(svgPath) || !/\.svg$/i.test(svgPath)) throw new Error("svgPath must be an absolute path to an .svg file.");
  if (!isAbsolute(previewPath) || !/\.svg$/i.test(previewPath)) throw new Error("previewPath must be an absolute path to a new .svg file.");
  if ((await stat(svgPath)).size > 500_000) throw new Error("The SVG is larger than 500 KB.");
  const lines = placeSvg(await readFile(svgPath, "utf8"), leftMm, topMm);
  const settings = { operation, powerPercent, speedMmS, passes };
  // Check it now against a typical calibration, so a design that doesn't fit is refused before anything moves.
  const typical = { offsetX: 0, offsetY: 0, maxDistance: 31 };
  checkGcode(buildGcode(lines, settings, typical, 25), lines, settings, typical, 25);
  await writeFile(previewPath, previewSvg(lines), { flag: "wx" });
  for (const [id, plan] of plans) if (plan.expires < Date.now()) plans.delete(id);
  const planId = randomUUID();
  plans.set(planId, { lines, settings, svgPath, expires: Date.now() + planMinutes * 60_000 });
  return { planId, previewPath, laser: "20W blue", bedMm: bed, ...describeJob(lines, settings), validForMinutes: planMinutes };
}

export async function loadM2Job(
  { host, planId, measureXMm, measureYMm, basePlateCovered = false }:
    { host?: string; planId: string; measureXMm: number; measureYMm: number; basePlateCovered?: boolean },
  options: M2Options = {}
) {
  const plan = plans.get(planId);
  if (!plan || plan.expires < Date.now()) throw new Error("That plan has expired or doesn't exist. Run m2_plan_job again.");
  if (plan.settings.operation === "cut" && !basePlateCovered) {
    throw new Error("A cut needs a laser-safe pad on the base plate. Ask the user to confirm it is there.");
  }
  return withPairedLaser(host, options, connect, async (laser, target) => {
    await laser.requireReady();
    const calibration = await laser.calibration();
    const spot = headPosition([measureXMm, measureYMm], calibration);
    if (spot[0] < 0 || spot[1] < 0 || spot[0] > 426 || spot[1] > 320) throw new Error("The laser can't measure at that point. Choose one further onto the bed.");
    let distance: number;
    try {
      distance = await laser.distanceAt(spot);
    } finally {
      await laser.moveTo([0, 0]);
    }
    const gcode = buildGcode(plan.lines, plan.settings, calibration, distance);
    checkGcode(gcode, plan.lines, plan.settings, calibration, distance);
    await laser.requireReady();
    const surfaceMm = Number((calibration.maxDistance - distance).toFixed(4));
    let state: string;
    try {
      await laser.upload("gcode.txt", Buffer.from(gcode));
      await laser.load(surfaceMm);
      state = await laser.state();
      for (let tries = 0; state !== "WorkReady" && tries < 20; tries++) {
        await delay(250);
        state = await laser.state();
      }
      if (state !== "WorkReady") throw new Error(`The laser did not get ready for the job (${state}).`);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      const cancelled = await laser.cancel().then(() => true, () => false);
      throw new Error(`${why} ` + (cancelled ? "The job was cancelled."
        : "Cancelling it failed too, so a job may still be loaded. Don't press the button on the laser. Turn it off and on again."));
    }
    plans.delete(planId);
    return {
      host: target, loaded: true, started: false, surfaceAboveBaseMm: Number(surfaceMm.toFixed(1)), ...describeJob(plan.lines, plan.settings),
      next: "The job is waiting on the laser. Pressing the laser's button starts it, so only a person standing there should. Use m2_cancel_job to unload it."
    };
  });
}

export async function cancelM2Job({ host }: { host?: string }, options: M2Options = {}) {
  return withPairedLaser(host, options, connect, async (laser, target) => {
    const before = await laser.state();
    if (before === "Idle" || before === "Sleep") return { host: target, cancelled: false, state: before, note: "No job was loaded or running." };
    await laser.cancel();
    let state = await laser.state();
    for (let tries = 0; state !== "Idle" && tries < 40; tries++) {
      await delay(250);
      state = await laser.state();
    }
    if (state !== "Idle") throw new Error(`The laser accepted the cancel but still reports ${state}. Open its lid.`);
    return { host: target, cancelled: true, stateBefore: before, state };
  });
}

function newFile(path: string, extension: string) {
  if (!isAbsolute(path) || !path.toLowerCase().endsWith(extension)) throw new Error(`The output must be an absolute path to a new ${extension} file.`);
}

/** Save a photo of the bed. With a plan, also save it with the job's lines drawn where they will land. */
export async function photoM2(
  { host, photoPath, planId, overlayPath, heightMm = 0 }: { host?: string; photoPath: string; planId?: string; overlayPath?: string; heightMm?: number },
  options: M2Options = {}
) {
  newFile(photoPath, ".jpg");
  if (Boolean(planId) !== Boolean(overlayPath)) throw new Error("Give planId and overlayPath together.");
  const plan = planId ? plans.get(planId) : undefined;
  if (planId && !plan) throw new Error("That plan has expired or doesn't exist. Run m2_plan_job again.");
  if (overlayPath) newFile(overlayPath, ".svg");
  return withPairedLaser(host, options, connect, async (laser, target) => {
    const state = await laser.state();
    const { photo, camera } = await laser.photo();
    await writeFile(photoPath, photo, { flag: "wx" });
    if (plan && overlayPath) await writeFile(overlayPath, overlaySvg(photo, camera, plan.lines, heightMm), { flag: "wx" });
    return {
      host: target, photoPath, ...(overlayPath ? { overlayPath } : {}), state,
      ...(state === "Sleep" ? { note: "The laser is asleep, so its lights are off and the photo is probably black." } : {})
    };
  });
}

/** Wait for the loaded job to start, then film it until it ends. */
export async function filmM2Job(
  { host, videoPath, maxSeconds }: { host?: string; videoPath: string; maxSeconds: number }, options: M2Options = {}
) {
  newFile(videoPath, ".mp4");
  return withPairedLaser(host, options, connect, async (laser, target) => {
    const deadline = Date.now() + maxSeconds * 1000;
    let started = false;
    let state = await laser.state();
    if (state !== "WorkReady" && state !== "WorkPlay") throw new Error(`No job is loaded or running (${state}).`);
    // Don't film the wait for the button: it can be long, and video fills memory quickly.
    while (state === "WorkReady" && Date.now() < deadline) {
      await delay(300);
      state = await laser.state();
    }
    if (state === "WorkReady") throw new Error("The job wasn't started in time, so there is no video.");
    started = state === "WorkPlay";
    const chunks = await laser.film(async () => {
      state = await laser.state();
      started ||= state === "WorkPlay";
      return Date.now() > deadline || !/^(WorkReady|WorkPlay|Moving)$|pause/i.test(state);
    });
    const { file, ...video } = toMp4(chunks);
    await writeFile(videoPath, file, { flag: "wx" });
    return { host: target, videoPath, ...video, jobStarted: started, stateAtEnd: state };
  });
}
