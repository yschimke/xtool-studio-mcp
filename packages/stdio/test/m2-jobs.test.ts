import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { PNG } from "pngjs";
import { WebSocketServer, type WebSocket } from "ws";
import { encodeFrame, encodePayload, pairM2, splitFrames } from "../src/m2-direct.js";
import { checkRows, fillRows, photoRows, placeJob, readLayers, readSvg, type Layer } from "../src/m2-design.js";
import { allLines, boxOf, buildGcode, checkGcode, checkSize, estimateSeconds, order, peakEnergy, type Operation, type Point } from "../src/m2-job.js";
import { readCamera, toPhoto } from "../src/m2-camera.js";
import { cancelM2Job, closeUpM2Job, closeUpSpots, filmM2Job, loadM2Job, pauseM2Job, photoM2, planM2Job, planM2TestGrid, repeatM2Job, watchM2Job } from "../src/m2-send.js";
import { findSpot, listJobs, listSettings, saveSettings, withLaserLock } from "../src/m2-store.js";
import { toMp4 } from "../src/mp4.js";

const calibration = { offsetX: 0.365405, offsetY: 0.819409, maxDistance: 31.1965 };
const settings = { powerPercent: 100, speedMmS: 8, passes: 1 };
const svg = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="50mm" height="50mm" viewBox="0 0 50 50">${body}</svg>`;
const plate = svg('<rect x="5" y="5" width="30" height="20" rx="3"/><circle cx="20" cy="15" r="4"/>');

const cut = (lines: Point[][]): Operation[] => [{ kind: "cut", lines, settings }];
const placeSvg = (source: string, left: number, top: number) => allLines(placeJob(cut(order(readSvg(source).flatMap(shape => shape.lines))), left, top));
const material = { name: "plywood", thicknessMm: 3, widthMm: 297, heightMm: 210, leftMm: 5, topMm: 15 };

test("a job has the commands, offsets and focus height a real 20W cut had", () => {
  const line: Point[] = [[179.989405, 154.049409], [190, 160], [179.989405, 154.049409]];
  const commands = buildGcode(cut([line]), calibration, 17.111).split("\n").filter(l => l && !l.startsWith("#"));
  assert.deepEqual(commands, [
    "G90", "G0 F3000", "G0 X0 Y0 U0 F7200", 'G198 P85 "M9401 D2 V500"', "M9064 B3", 'G198 P70 "M9064 B3"',
    'G198 P78 "M9064 B3"', "M9039 C2", 'G198 P69 "M9039 C2"', 'G198 P76 "M9039 V50"', 'G198 P76 "M9043 H11 I11 J11 K11 L11 M11"',
    "M1001 S2P0A150", "M1002 S0P1A1000", "M32 X1000Y1000", "G0X179.624Y143.43", "G0Z11.411", "G0X179.624Y143.43",
    "G1X189.635Y149.381S1000F480", "G1X179.624Y143.43", "G1 Z0 F1200 S0", "G1 X0 Y0 U0 F18000"
  ]);
});

test("places the design, keeps rounded corners and cuts holes first", () => {
  const lines = placeSvg(plate, 10, 20);
  const box = boxOf(lines);
  for (const [got, want] of [[box.left, 10], [box.top, 20], [box.right, 40], [box.bottom, 40]] as const) assert.ok(Math.abs(got - want) < 0.03);
  assert.equal(lines.length, 2);
  const [hole, outside] = lines.map(line => boxOf([line]));
  assert.ok(hole!.right - hole!.left < outside!.right - outside!.left);
  for (const [x, y] of lines[0]!) assert.ok(Math.abs(Math.hypot(x - 25, y - 30) - 4) < 0.03);
  assert.ok(lines[1]!.every(([x, y]) => Math.hypot(x - 10, y - 20) > 1.2), "corner is square");
});

test("the safety check refuses a job that was changed", () => {
  const lines = placeSvg(plate, 10, 20);
  const gcode = buildGcode(cut(lines), calibration, 25);
  const check = (text: string) => () => checkGcode(text, cut(lines), calibration, 25);
  check(gcode)();
  assert.throws(check(gcode.replace(/S1000F480/, "S1000F60")), /wrong speed/);
  assert.throws(check(gcode.replace(/S1000F480/, "S900F480")), /wrong power/);
  assert.throws(check(gcode.replace(/G1X[\d.]+Y[\d.]+\n/, "G1X200Y200\n")), /burning outside the design/);
  assert.throws(check(gcode.replace(/G0Z[\d.]+/, "G0Z30")), /focus height/);
  assert.throws(check(gcode.replace(/(G0X[\d.]+Y[\d.]+)/, "$1S1000F480")), /travel move/);
  assert.throws(check(gcode.replace(/S1000F480/, "")), /without its power/);
  assert.throws(check(gcode.replace("M9064 B3", "M9999 B3")), /unexpected command/);
  assert.throws(check(gcode.replace("# motion_start\n", "# motion_start ")), /inside a comment/);
  assert.throws(check(gcode.replace("G1 Z0 F1200 S0\n", "")), /beam off/);
  assert.throws(check(gcode.replace(/G0X427?|G0X[\d.]+/, "G0X427")), /off the bed/);
  const moves = gcode.split("\n").filter(line => /^G[01]X/.test(line)).join("\n");
  assert.throws(check(gcode.replace("# JS002 END", `${moves}\n# JS002 END`)), /more or less than planned/);
  assert.throws(() => checkGcode(gcode, cut(placeSvg(plate, 10, 2)), calibration, 25), /past where the beam/);
});

let dir: string;
let tls: { key: Buffer; cert: Buffer };
let planned = 0;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "m2-jobs-test-"));
  const [key, cert] = [join(dir, "key"), join(dir, "crt")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=m2", "-keyout", key, "-out", cert], { stdio: "ignore" });
  tls = { key: await readFile(key), cert: await readFile(cert) };
  await writeFile(join(dir, "plate.svg"), plate);
});
after(() => rm(dir, { recursive: true, force: true }));

// A camera looking straight down from 150 mm above the middle of the bed, with a little lens distortion.
const lens = { image_width: 2592, image_height: 1944, fx: 900, fy: 900, cx: 1296, cy: 972, k1: 0.1, k2: 0, k3: 0, k4: 0, k5: 0, k6: 0, p1: 0, p2: 0 };
const position = { once_calib: { camera_rvec: [[0], [0], [0]], camera_tvec: [[-216], [-169.5], [150]], z: 0 } };
const picture = Buffer.from("not really a jpeg");
// The headers come from the M2's own 1600 x 1200 stream. The pictures are placeholders.
const keyframe = Buffer.from("00000001674d001f89894032012e2000000001" + "68ee3c80" + "000000016588800400", "hex");
const delta = Buffer.from("00000001419a002004", "hex");

type Request = { method: string; url: string; data: Record<string, any>; params: Record<string, any>; transactionId: number };
type Faults = { state?: string; lidOpen?: boolean; head?: string; distance?: number; damage?: boolean; refuseJob?: boolean; refuseCancel?: boolean; openLidAfterMeasuring?: boolean; openLidAtPhoto?: boolean };

/** A stand-in for the M2 that moves, measures, takes files and holds jobs the way the real one was seen to. */
async function fakeM2(faults: Faults = {}) {
  const requests: Request[] = [];
  const laser = { state: faults.state ?? "Idle", count: 7, lidOpen: faults.lidOpen ?? false, at: { x: 0, y: 0 }, measuredAt: { x: 0, y: 0 }, file: Buffer.alloc(0), started: false };
  const calibrationFile = Buffer.from(JSON.stringify({ maxZVDistance: 31.1965, touch_offset_x: 0.365405, touch_offset_y: 0.819409 }));
  const server = createServer(tls);
  const sockets = new WebSocketServer({ server });
  const mains = new Set<WebSocket>();
  let files: WebSocket;
  let video: WebSocket;
  let filming: NodeJS.Timeout | undefined;
  let upload: Request["data"] | undefined;
  const notice = (name: string, info: unknown) => setTimeout(() => mains.forEach(main => main.send(encodeFrame({ type: "request", method: "NOTIFY", params: {}, data: [{ info, level: "NOTICE", name }] }))), 5);
  const ask = (at: number, size: number) => {
    const request = Buffer.alloc(10);
    request.writeUInt8(1, 0);
    request.writeUInt8(upload!.channel, 1);
    request.writeUIntBE(at, 2, 5);
    request.writeUIntBE(size, 7, 3);
    files.send(encodePayload(33, request));
  };
  const answer = ({ url, data, params }: Request): { code: number; data?: unknown; message?: string } => {
    switch (url) {
      case "/v1/user/ping": return { code: 0 };
      case "/v1/user/parity": return { code: 0, data: { token: "kept", sessionToken: "s" } };
      case "/v1/project/running/status": return { code: 0, data: { state: laser.state, motion_status: false, homing_status: false } };
      case "/v1/project/process/statistics": return { code: 0, data: { count: String(laser.count), singleTime: 306 } };
      case "/v1/project/peripheral/lid": return { code: 0, data: { state: laser.lidOpen } };
      case "/v1/project/peripheral/pallet": return { code: 0, data: { raiseKit_connected: false } };
      case "/v1/project/laser-head/info": return { code: 0, data: { type: faults.head ?? "LASER_BLUE_20W", sn: "HEAD1" } };
      case "/v1/project/control/absolute-move": {
        const stay = data.coor.x === laser.at.x && data.coor.y === laser.at.y;
        laser.at = data.coor;
        notice("/v1/project/device/move/finish", { code: stay ? -2 : 0 });
        return { code: 0 };
      }
      case "/v1/project/device/coordinate": return { code: 0, data: { ...laser.at, z: 0 } };
      case "/v1/project/control/home": notice("/v1/project/device/go-home/result", { code: 0 }); return { code: 0 };
      case "/v1/project/measure/execute":
        laser.measuredAt = laser.at;
        if (faults.openLidAfterMeasuring) laser.lidOpen = true;
        notice("/v1/project/device/measure", { code: 0, distance: faults.distance ?? 27.23699951171875 });
        return { code: 0 };
      case "/v1/project/measure/control": laser.at = { x: 0, y: 0 }; return { code: 0 };
      case "/v1/platform/camera/calibration/params": return { code: 0, data: { value: JSON.stringify(lens) } };
      case "/v1/platform/camera/snap": if (faults.openLidAtPhoto) laser.lidOpen = true; return { code: 0, data: { filename: "/tmp/far.jpg" } };
      case "/v1/platform/camera/live":
        clearInterval(filming);
        if (params.action === "start") {
          filming = setInterval(() => {
            if (frame === 40) laser.state = "Idle";
            // The real M2 closes the stream after about a minute.
            if (frame === 20) { frame++; clearInterval(filming); return video.close(); }
            video.send(encodePayload(34, Buffer.concat([Buffer.from([0]), frame++ % 10 ? delta : keyframe])));
          }, 40);
        }
        return { code: 0 };
      case "/v1/filetransfer/download":
        served = data.filename.endsWith("global_calib.json") ? Buffer.from(JSON.stringify(position)) : data.filename.endsWith(".jpg") ? picture : calibrationFile;
        if (served !== calibrationFile) return { code: 0, data: { filesize: served.length, digestdata: createHash("md5").update(served).digest("hex") } };
        return { code: 0, data: { filesize: calibrationFile.length, digestdata: createHash("md5").update(faults.damage ? "x" : calibrationFile).digest("hex") } };
      case "/v1/filetransfer/finish": return { code: 0 };
      case "/v1/filetransfer/upload":
        upload = data;
        laser.file = Buffer.alloc(data.filesize);
        setTimeout(() => ask(0, 700), 5);
        return { code: 0, data: { channel: data.channel, packetsize: 256 } };
      case "/v1/project/process/parameter":
        if (faults.refuseJob) return { code: 500, message: "no" };
        laser.state = "WorkReady";
        return { code: 0 };
      case "/v1/project/device/control":
        if (faults.refuseCancel) return { code: 1, message: "no" };
        if (params.action === "CANCEL") laser.state = "Idle"; else if (params.action === "PAUSE") laser.state = "WorkPause"; else laser.started = true;
        return { code: 0 };
      default: return { code: 404, message: "unexpected" };
    }
  };
  let received = 0;
  let served = calibrationFile;
  let frame = 0;
  sockets.on("connection", (socket, request) => {
    if (request.url!.includes("function=file_stream")) files = socket;
    else if (request.url!.includes("function=media_stream")) video = socket;
    else {
      mains.add(socket);
      socket.on("close", () => mains.delete(socket));
    }
    socket.on("message", data => {
      for (const { type, payload } of splitFrames(data as Buffer).frames) {
        if (type === 4) {
          const message = JSON.parse(payload.toString()) as Request;
          if (message.url !== "/v1/user/ping") requests.push(message);
          socket.send(encodeFrame({ type: "response", transactionId: message.transactionId, ...answer(message) }));
        } else if (payload[0] === 1) {
          const [half, header] = [Math.ceil(served.length / 2), Buffer.alloc(7)];
          for (const at of [0, half]) {
            header.writeUInt8(129, 0);
            header.writeUInt8(payload[1]!, 1);
            header.writeUIntBE(at, 2, 5);
            socket.send(encodePayload(33, Buffer.concat([header, served.subarray(at, at ? undefined : half)])));
          }
        } else if (payload[0] === 129) {
          const at = payload.readUIntBE(2, 5);
          assert.ok(payload.length - 7 <= 256, "larger packets than agreed");
          payload.copy(laser.file, at, 7);
          received = at + payload.length - 7;
          if (received === laser.file.length) {
            const ok = createHash("md5").update(laser.file).digest("hex") === upload!.digestdata;
            socket.send(encodeFrame({ channel: upload!.channel, code: ok ? 0 : 1, message: "" }));
          } else if (received % 700 === 0) ask(received, 700);
        }
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const options = { storePath: join(dir, `store-${(server.address() as AddressInfo).port}`, "m2.json"), port: (server.address() as AddressInfo).port };
  await pairM2({ host: "127.0.0.1", waitSeconds: 10 }, options);
  requests.length = 0;
  return {
    laser, requests, options, urls: () => requests.map(r => r.url),
    stop: async () => { clearInterval(filming); sockets.clients.forEach(c => c.terminate()); await new Promise(resolve => server.close(resolve)); }
  };
}

const place = () => ({ name: "plate", previewPath: join(dir, `preview-${++planned}.svg`), leftMm: 10, topMm: 20, material });
const plan = (layer: Partial<Layer> = {}) => planM2Job({ ...place(), layers: [{ kind: "cut", svgPath: join(dir, "plate.svg"), ...settings, ...layer }] });
const spot = { measureXMm: 30, measureYMm: 35, basePlateCovered: true };

test("measures, loads the job, and leaves it waiting for the button", async () => {
  const m2 = await fakeM2();
  try {
    const { planId, previewPath, placementMm } = await plan();
    assert.deepEqual(placementMm, { left: 10, top: 20, right: 40, bottom: 40 });
    assert.match(await readFile(previewPath, "utf8"), /<path/);
    const result = await loadM2Job({ planId, ...spot }, m2.options);
    assert.equal(result.started, false);
    assert.equal(m2.laser.state, "WorkReady");
    assert.equal(m2.laser.started, false);
    assert.ok(!m2.requests.some(r => JSON.stringify(r).includes("START")));
    assert.ok(Math.abs(m2.laser.measuredAt.x - 29.635) < 0.001 && Math.abs(m2.laser.measuredAt.y - 24.381) < 0.001);
    assert.deepEqual({ x: m2.laser.at.x, y: m2.laser.at.y }, { x: 0, y: 0 });
    const file = m2.laser.file.toString();
    assert.match(file, /G0Z21\.536\n/);
    checkGcode(file, cut(placeSvg(plate, 10, 20)), calibration, 27.236);
    const { taskID, ...job } = m2.requests.find(r => r.url === "/v1/project/process/parameter")!.data;
    assert.ok(taskID);
    assert.deepEqual(job, {
      filetype: "TXT", filename: "gcode.txt", mode: "MOTOR", type: "PROCESS", workhead: "BLUE_20W",
      processMode: "PLANE", thickness: 3.9605, raiseKit: false, smokeFanSpeed: 1000
    });
    await assert.rejects(loadM2Job({ planId, ...spot }, m2.options), /expired or doesn't exist/);
    assert.equal((await cancelM2Job({}, m2.options)).cancelled, true);
    assert.equal(m2.laser.state, "Idle");
    assert.equal((await cancelM2Job({}, m2.options)).cancelled, false);
  } finally {
    await m2.stop();
  }
});

test("moves nothing unless the laser is idle, closed and fitted with the 20W head", async () => {
  for (const [faults, message] of [
    [{ state: "WorkPlay" }, /not idle/], [{ state: "WorkReady" }, /not idle/], [{ state: "Sleep" }, /asleep/], [{ lidOpen: true }, /lid is open/],
    [{ head: "LASER_BLUE_10W" }, /Only the 20W/], [{ damage: true }, /damaged/]
  ] as [Faults, RegExp][]) {
    const m2 = await fakeM2(faults);
    try {
      await assert.rejects(loadM2Job({ planId: (await plan()).planId, ...spot }, m2.options), message);
      const acted = m2.urls().filter(url => /move|home|measure|upload|parameter|control/.test(url));
      assert.deepEqual(acted, [], String(message));
    } finally {
      await m2.stop();
    }
  }
});

test("loads nothing after a bad measurement or an opened lid", async () => {
  for (const [faults, message] of [[{ distance: 40 }, /working range/], [{ openLidAfterMeasuring: true }, /lid is open/]] as [Faults, RegExp][]) {
    const m2 = await fakeM2(faults);
    try {
      await assert.rejects(loadM2Job({ planId: (await plan()).planId, ...spot }, m2.options), message);
      assert.ok(!m2.urls().some(url => /upload|parameter/.test(url)));
      assert.deepEqual({ x: m2.laser.at.x, y: m2.laser.at.y }, { x: 0, y: 0 });
    } finally {
      await m2.stop();
    }
  }
});

test("cancels when loading fails, and warns when it can't", async () => {
  for (const [faults, message] of [[{ refuseJob: true }, /The job was cancelled/], [{ refuseJob: true, refuseCancel: true }, /Don't press the button/]] as [Faults, RegExp][]) {
    const m2 = await fakeM2(faults);
    try {
      await assert.rejects(loadM2Job({ planId: (await plan()).planId, ...spot }, m2.options), message);
    } finally {
      await m2.stop();
    }
  }
});

test("a design that doesn't fit is refused before anything is contacted", async () => {
  await assert.rejects(planM2Job({ ...place(), layers: [{ kind: "cut", svgPath: join(dir, "plate.svg"), ...settings }], previewPath: join(dir, "far.svg"), leftMm: 420, material: { ...material, leftMm: 200 } }), /past where the beam/);
  await assert.rejects(readFile(join(dir, "far.svg")), /ENOENT/);
});

const light = { powerPercent: 20, speedMmS: 80, passes: 1 };

test("anything that could reach the base plate needs a pad", async () => {
  const m2 = await fakeM2();
  try {
    const uncovered = { measureXMm: 30, measureYMm: 35 };
    const thin = { ...place(), material: { ...material, thicknessMm: 0.3 }, layers: [{ kind: "score" as const, svgPath: join(dir, "plate.svg"), ...light }] };
    for (const planned of [await plan(), await plan({ kind: "score" }), await plan({ kind: "cut", ...light }), await plan({ kind: "score", ...light, passes: 3 }), await planM2Job(thin)]) {
      assert.equal(planned.needsBasePlatePad, true);
      await assert.rejects(loadM2Job({ planId: planned.planId, ...uncovered }, m2.options), /needs a laser-safe pad/);
    }
    // Two light steps on the same spot add up.
    const layer = { kind: "score" as const, svgPath: join(dir, "plate.svg"), ...light };
    assert.equal((await planM2Job({ ...place(), layers: [layer, { ...layer }, { ...layer }] })).needsBasePlatePad, true);
    assert.equal(m2.requests.length, 0);
    const { planId, needsBasePlatePad } = await plan({ kind: "score", ...light });
    assert.equal(needsBasePlatePad, false);
    assert.equal((await loadM2Job({ planId, ...uncovered }, m2.options)).loaded, true);
    assert.deepEqual([...new Set(m2.laser.file.toString().match(/S\d+F\d+/g))], ["S200F4800"]);
    assert.equal(m2.requests.find(r => r.url === "/v1/project/process/parameter")!.data.smokeFanSpeed, 600);
  } finally {
    await m2.stop();
  }
});

test("counts the energy of straight, shared and retraced lines", () => {
  const score = (...lines: Point[][]): Operation => ({ kind: "score", lines, settings });
  const near = (job: Operation[], want: number) => assert.ok(Math.abs(peakEnergy(job) - want) < 1e-9, `${peakEnergy(job)} is not ${want}`);
  const across: Point[] = [[10, 30], [50, 30]];
  const down: Point[] = [[30, 10], [30, 50]];
  near([score(across)], 2.5);
  near([score(down)], 2.5);
  near([score(across), score(across)], 5);
  near([score(across), score([[10, 60], [50, 60]])], 2.5);
  near([score(across, down)], 2.5);
  near([score([[10, 30], [50, 30], [10, 30]])], 5);
  const box = (x: number): Point[] => [[x, 0], [x + 10, 0], [x + 10, 10], [x, 10], [x, 0]];
  near([score(box(0))], 2.5);
  near([score(box(0), box(10))], 5);
});

test("refuses outlines too long to check for retraced lines", () => {
  const back = (times: number): Operation => ({ kind: "score", settings, lines: [Array.from({ length: times + 1 }, (_, i): Point => [i % 2 * 400, 0])] });
  checkSize([back(500)]);
  assert.equal(Math.round(peakEnergy([back(500)]) / 2.5), 500);
  assert.throws(() => checkSize([back(501)]), /200 m/);
  assert.throws(() => checkSize([back(300), back(300)]), /200 m/);
  checkSize([{ ...back(501), rows: true }]);
});

test("leaves out invisible shapes and refuses part-transparent ones", () => {
  const shapes = readSvg(svg('<g opacity="0"><path d="M0 0h5"/></g><g display="none"><path display="inline" d="M0 0h5"/></g><path style="opacity:0" d="M0 0h5"/><path fill="none" stroke="red" stroke-width="0" d="M0 0h5"/><path fill="none" d="M0 0h5"/>' +
    '<path opacity="1" fill-opacity="0" stroke="red" d="M0 0h5v5z"/>'));
  assert.deepEqual(shapes.map(({ fill, stroke }) => [fill, stroke]), [[undefined, "#ff0000"]]);
  for (const bad of ['<path opacity="0.5" d="M0 0h1"/>', '<path style="fill-opacity:50%" d="M0 0h1"/>']) assert.throws(() => readSvg(svg(bad)), /part-transparent/);
});

test("refuses material that isn't there, and measuring beside it", async () => {
  const m2 = await fakeM2({ distance: 31 });
  try {
    await assert.rejects(loadM2Job({ planId: (await plan()).planId, ...spot }, m2.options), /material may be missing/);
    assert.ok(!m2.urls().some(url => /upload|parameter/.test(url)));
    await assert.rejects(loadM2Job({ planId: (await plan()).planId, ...spot, measureXMm: 400 }, m2.options), /point on the material/);
    await assert.rejects(planM2Job({ ...place(), material: { ...material, widthMm: 30 }, layers: [{ kind: "cut", svgPath: join(dir, "plate.svg"), ...settings }] }), /doesn't fit on the material/);
  } finally {
    await m2.stop();
  }
});

test("reads transforms, inherited colors and scaled pages, and refuses what it can't draw", () => {
  const [a, b, ...rest] = readSvg(`<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="100mm" height="50mm" viewBox="0 0 200 100">
    <defs><path d="M0 0L1 1"/></defs><g fill="none" stroke="#F00" stroke-width="2" transform="translate(20 0)"><g transform="scale(2)"><rect x="5" y="5" width="10" height="10"/></g></g>
    <path style="fill:black;fill-rule:evenodd" d="M0 0h10v10z"/><circle r="3" display="none"/></svg>`);
  assert.equal(rest.length, 0);
  assert.deepEqual(boxOf(a!.lines), { left: 15, top: 5, right: 25, bottom: 15 });
  assert.deepEqual([a!.fill, a!.stroke, a!.pen.width], [undefined, "#ff0000", 2]);
  assert.deepEqual([b!.fill, b!.stroke, b!.evenOdd], ["#000000", undefined, true]);
  for (const bad of ['<text x="1">hi</text>', '<use href="#a"/>', '<path clip-path="url(#a)" d="M0 0h1"/>', '<style>path{fill:red}</style>', '<image href="x"/>', '<g>',
    '<path fill="url(#p)" d="M0 0h1"/>', '<path stroke="rgba(0,0,0,.1)" d="M0 0h1"/>', '<path fill="#ff000080" d="M0 0h1"/>', '<path marker-end="url(#a)" d="M0 0h1"/>',
    '<path transform="scale(2" d="M0 0h1"/>', '<path style="transform:scale(2)" d="M0 0h1"/>']) {
    assert.throws(() => readSvg(svg(bad)), Error, bad);
  }
  assert.throws(() => readSvg('<svg width="10" height="10"/>'), /in mm/);
  assert.throws(() => readSvg('<svg width="10mm" height="10mm"/>'), /viewBox/);
  assert.throws(() => readSvg(svg('<rect width="10mm" height="5"/>')), /without units/);
  assert.throws(() => readSvg('<svg width="10mm" height="10mm" transform="scale(2)"/>'), /outermost/);
  assert.deepEqual(["yellow", "#FF0", "rgb(255, 255, 0)"].map(color => readSvg(svg(`<path fill="${color}" d="M0 0h1"/>`))[0]!.fill), Array(3).fill("#ffff00"));
  assert.throws(() => readSvg(svg('<path fill="tomato" d="M0 0h1"/>')), /Write it like/);
  assert.equal(readSvg(svg('<path style="display:none !important" d="M0 0h1"/>')).length, 0);
  assert.throws(() => order(Array.from({ length: 2001 }, (_, i): Point[] => [[i, 0], [i, 1]])), /too many lines/);
});

test("engraves scaled strokes at their real width, and refuses stretched ones", async () => {
  const engrave = async (transform: string, kind: "engrave" | "score" = "engrave") => {
    const path = join(dir, `stroke-${++planned}.svg`);
    await writeFile(path, svg(`<path transform="${transform}" fill="none" stroke="black" stroke-width="1" d="M2 5h10"/>`));
    return boxOf(allLines((await readLayers([{ kind, svgPath: path, ...light }])).job));
  };
  const { top, bottom } = await engrave("rotate(90 7 7) scale(2)");
  const { left, right } = await engrave("translate(5 0) scale(2)");
  assert.ok(Math.abs(bottom - top - 20) < 0.15 && Math.abs(right - left - 20) < 0.01);
  for (const uneven of ["scale(2 1)", "skewX(20)"]) {
    await assert.rejects(engrave(uneven), /stretched or skewed/);
    await engrave(uneven, "score");
  }
});

test("draws stroke corners and ends as the SVG says", async () => {
  const size = async (style: string, d = "M10 10L20 10L20 20") => {
    const path = join(dir, `corner-${++planned}.svg`);
    await writeFile(path, svg(`<path fill="none" stroke="black" stroke-width="4" ${style} d="${d}"/>`));
    const { lines } = (await readLayers([{ kind: "engrave", svgPath: path, ...light }])).job[0]!;
    const top = Math.max(...lines.filter(([a]) => Math.abs(a![1] - 8.05) < 0.001).flat().map(([x]) => x));
    return [boxOf(lines).left, top, boxOf(lines).bottom].map(n => Number(n.toFixed(1)));
  };
  assert.deepEqual(await size(""), [10, 22, 20]);
  assert.deepEqual(await size('stroke-linejoin="bevel"'), [10, 20.1, 20]);
  assert.deepEqual(await size('stroke-miterlimit="1"'), [10, 20.1, 20]);
  assert.deepEqual(await size('stroke-linecap="square"'), [8, 22, 22]);
  const [left, corner, bottom] = await size('stroke-linejoin="round" stroke-linecap="round"');
  assert.ok(left === 8 && bottom! >= 21.9 && corner! > 20.2 && corner! < 20.6);
  assert.deepEqual((await size("", "M10 10h10v10h-10z")).slice(0, 2), [8, 22]);
  await assert.rejects(size('stroke-linejoin="arcs"'), /stroke style/);
});

test("refuses designs far too large to fill, without trying", () => {
  const square = (size: number): Point[] => [[0, 0], [size, 0], [size, size], [0, size]];
  assert.throws(() => fillRows([{ lines: [square(1e9)], evenOdd: false }], 0.05), /larger than the laser's bed/);
  assert.throws(() => fillRows([{ lines: Array.from({ length: 2000 }, () => square(300)), evenOdd: false }], 0.05), /too detailed/);
});

test("fills a row that passes through a corner without leaking into the gaps", () => {
  // A corner on a row, give or take rounding, belongs to one of its two edges. Losing both turns the row inside out.
  for (let row = 0; row < 3000; row++) for (const nudge of [0, 1e-14, -1e-14, 3e-14, -3e-14]) {
    const y = (row + 0.5) * 0.1;
    const corner: Point[] = [[0, y + nudge - 1], [1, y + nudge], [0, y + nudge + 1]];
    const filled = fillRows([{ lines: [corner], evenOdd: true }], 0.1).filter(([start]) => Math.abs(start![1] - y) < 1e-9);
    assert.equal(filled.length, 1, `row at ${y} mm`);
  }
});

test("refuses rows that don't match the design", () => {
  const square = (x: number, size: number): Point[] => [[x, x], [x + size, x], [x + size, x + size], [x, x + size]];
  const areas = [{ lines: [square(0, 10), square(3, 4)], evenOdd: true }, { lines: [square(8, 6)], evenOdd: false }];
  const rows = fillRows(areas, 0.1);
  checkRows(rows, areas, 0.1);
  assert.throws(() => checkRows([...rows, [[3, 5.05], [7, 5.05]]], areas, 0.1), /stray line/);
  assert.throws(() => checkRows(rows.filter(([a]) => Math.abs(a![1] - 5.05) > 0.01), areas, 0.1), /5\.05 mm down/);
});

test("fills areas once, leaves holes, and alternates direction", () => {
  const square = (x: number, size: number): Point[] => [[x, x], [x + size, x], [x + size, x + size], [x, x + size], [x, x]];
  const area = (rows: Point[][], spacing: number) => rows.reduce((sum, [a, b]) => sum + Math.abs(b![0] - a![0]), 0) * spacing;
  const near = (got: number, want: number) => assert.ok(Math.abs(got - want) < 0.01, `${got} is not ${want}`);
  near(area(fillRows([{ lines: [square(0, 10), square(2, 4)], evenOdd: true }], 0.1), 0.1), 84);
  near(area(fillRows([{ lines: [square(0, 10), square(2, 4).reverse()], evenOdd: false }], 0.1), 0.1), 84);
  near(area(fillRows([{ lines: [square(0, 10), square(2, 4)], evenOdd: false }], 0.1), 0.1), 100);
  near(area(fillRows([{ lines: [square(0, 10)], evenOdd: false }, { lines: [square(5, 10)], evenOdd: false }], 0.1), 0.1), 175);
  const [first, second] = fillRows([{ lines: [square(0, 10)], evenOdd: false }], 0.1);
  assert.ok(first![0]![0] < first![1]![0] && second![0]![0] > second![1]![0]);
});

test("a photo burns in proportion to its darkness", () => {
  const image = (level: number, alpha = 255) => ({ width: 50, height: 50, data: Uint8Array.from({ length: 10000 }, (_, i) => i % 4 === 3 ? alpha : level) });
  const share = (rows: Point[][]) => rows.reduce((sum, [a, b]) => sum + Math.abs(b![0] - a![0]), 0) * 0.1 / 100;
  assert.equal(photoRows(image(255), 10, 0.1).length, 0);
  assert.equal(photoRows(image(0, 0), 10, 0.1).length, 0);
  assert.ok(Math.abs(share(photoRows(image(0), 10, 0.1)) - 1) < 0.001);
  assert.ok(Math.abs(share(photoRows(image(191), 10, 0.1)) - 0.25) < 0.02);
  assert.ok(Math.abs(share(photoRows(image(191), 10, 0.1, true)) - 0.75) < 0.02);
});

test("reads PNG photos, but not ones too big for memory", async () => {
  const png = PNG.sync.write(Object.assign(new PNG({ width: 20, height: 20 }), { data: Buffer.alloc(1600, 255).fill(Buffer.from([0, 0, 0, 255]), 0, 800) }));
  const [good, huge] = [join(dir, "good.png"), join(dir, "huge.png")];
  await writeFile(good, png);
  const claimed = Buffer.from(png);
  claimed.writeUInt32BE(20000, 16);
  claimed.writeUInt32BE(20000, 20);
  await writeFile(huge, claimed);
  const read = (imagePath: string) => readLayers([{ kind: "engrave", imagePath, widthMm: 10, ...light }]);
  const box = boxOf((await read(good)).job[0]!.lines);
  assert.ok(Math.abs(box.right - 10) < 0.01 && Math.abs(box.bottom - 4.95) < 0.01);
  await assert.rejects(read(huge), /million pixels/);
});

test("a mixed job engraves first and cuts last, with the beam off while speeding up", async () => {
  const path = join(dir, "mixed.svg");
  await writeFile(path, svg('<rect x="0" y="0" width="40" height="30" fill="none" stroke="red"/><rect x="10" y="10" width="20" height="5"/><path stroke="#0a0" d="M0 0h5"/>'));
  const { job, unusedColors } = await readLayers([
    { kind: "cut", svgPath: path, color: "#f00", ...settings }, { kind: "engrave", svgPath: path, color: "black", powerPercent: 50, speedMmS: 100, passes: 1 }
  ]);
  assert.deepEqual(job.map(({ kind }) => kind), ["engrave", "cut"]);
  assert.deepEqual(unusedColors, ["#00aa00"]);
  const placed = placeJob(job, 20, 20);
  const gcode = buildGcode(placed, calibration, 25);
  checkGcode(gcode, placed, calibration, 25);
  const check = (text: string) => () => checkGcode(text, placed, calibration, 25);
  assert.throws(check(gcode.replace(/(Y19\.431\nG1X[\d.]+Y19\.431)\n/, "$1S500\n")), /burning outside/);
  assert.throws(check(gcode.replace("M32 X2300Y2300", "M32 X1000Y1000")), /mixed up/);
  assert.throws(check(gcode.replace("G1F6000S0", "G1F600S0")), /wrong speed/);
  assert.throws(check(gcode.replace("G1F6000S0\n", "")), /without its power and speed/);
  assert.ok(gcode.indexOf("S1000F480") > gcode.lastIndexOf("S500"));
  assert.ok(gcode.indexOf("# JS002 VECTOR HEAD") > gcode.lastIndexOf("S500"));
});

test("engraves with the commands Studio used for a filled square", () => {
  const row = (y: number, from: number, to: number): Point[] => [[from, y], [to, y]];
  const job: Operation[] = [{
    kind: "engrave", rows: true, spacing: 0.1, settings: { powerPercent: 20, speedMmS: 240, passes: 1 }, lines: [row(25, 85, 93), row(25.1, 93, 85)]
  }];
  const gcode = buildGcode(job, calibration, 26.141);
  checkGcode(gcode, job, calibration, 26.141);
  const lines = gcode.split("\n");
  assert.ok(lines.includes('G198 P76 "M9043 H1 I1 J1 K194 L1 M1"') && lines.includes('# WorkingInfo={"proc_mode":[2]}'));
  // Studio's rows also drift by up to 0.012 mm up or down, which is left out.
  assert.deepEqual(lines.slice(lines.indexOf("# JS002 BITMAP HEAD")), [
    "# JS002 BITMAP HEAD", "# motion_start", "M1001 S2P0B30", "M1002 S0P2A150", "M32 X2300Y2300",
    '# blockConfig={"powerFactor":0.2,"density":"10.00","power":[0,200],"bitmapMode":"grayscale"}', "", "",
    "G1F14400S0", "G0X64.711Y14.381", "G0Z20.441", "G1Y14.401S0", "G1Y14.381",
    "G1X84.711Y14.381", "G1X92.711Y14.381S200", "G1X112.711Y14.381S0",
    "G1Y14.501", "G1Y14.481", "G1X112.559", "G1X92.559Y14.481", "G1X84.559Y14.481S200", "G1X64.559Y14.481S0",
    "# JS002 END", "G1 Z0 F1200 S0", "G1 X0 Y0 U0 F18000", ""
  ]);
});

test("estimates the real 55 x 26 mm tag cut, which took 24 seconds", () => {
  const tag: Point[] = [[180, 150], [235, 150], [235, 176], [180, 176], [180, 150]];
  const seconds = estimateSeconds(buildGcode(cut([tag]), calibration, 25));
  assert.ok(seconds >= 22 && seconds <= 30, String(seconds));
});

test("plans a labelled test grid, one setting per square", async () => {
  const grid = { kind: "engrave" as const, powers: [10, 20, 30], speeds: [100, 200], passes: 1, cellMm: 6, gapMm: 2, label: light };
  const planned = await planM2TestGrid({ ...place(), leftMm: 60, grid });
  assert.equal(planned.legend.length, 6);
  assert.equal(planned.steps.length, 7);
  assert.match(planned.warnings!.join(), /only been tried with solid rectangles/);
  const tried = await planM2TestGrid({ ...place(), leftMm: 60, grid: { ...grid, powers: [20, 60], speeds: [240], label: undefined } });
  assert.equal(tried.warnings, undefined);
  assert.deepEqual(planned.legend[4], { row: 2, column: 2, powerPercent: 20, speedMmS: 200 });
});

test("finishes every pass of a hole before cutting around it", () => {
  const square = (x: number, size: number): Point[] => [[x, x], [x + size, x], [x + size, x + size], [x, x + size], [x, x]];
  const job: Operation[] = [{ kind: "cut", settings: { ...settings, passes: 3 }, lines: order([square(20, 40), square(30, 10)]) }];
  const gcode = buildGcode(job, calibration, 25);
  checkGcode(gcode, job, calibration, 25);
  const starts = [...gcode.matchAll(/G0X([\d.]+)Y[\d.]+\nG1/g)].map(match => Math.round(Number(match[1])));
  assert.deepEqual(starts, [30, 30, 30, 20, 20, 20]);
});

test("gives the laser one job at a time", async () => {
  const m2 = await fakeM2();
  try {
    const plans = [await plan(), await plan({ kind: "score", ...light })];
    const results = await Promise.allSettled(plans.map(({ planId }) => loadM2Job({ planId, ...spot }, m2.options)));
    const loaded = results.findIndex(({ status }) => status === "fulfilled");
    const refused = results[1 - loaded] as PromiseRejectedResult;
    assert.match(String(refused.reason), /already being given a job/);
    assert.equal(m2.requests.filter(r => r.url === "/v1/project/process/parameter").length, 1);
    assert.ok(!m2.requests.some(r => JSON.stringify(r).includes("CANCEL")), "the refused call leaves the other's job alone");
    assert.match(m2.laser.file.toString(), loaded ? /S200F4800/ : /S1000F480/);
  } finally {
    await m2.stop();
  }
});

test("respects another server's lock, and takes over one left behind", async () => {
  const folder = await mkdtemp(join(dir, "lock-"));
  const options = { storePath: join(folder, "m2.json") };
  const path = (number: number) => join(folder, `m2-busy-10.0.0.1.lock-${number}`);
  const run = () => withLaserLock("10.0.0.1", options, async () => "ran");
  // The parent process is another live program.
  await writeFile(path(1), String(process.ppid));
  await assert.rejects(run(), /already being given a job/);
  assert.equal(await withLaserLock("10.0.0.2", options, async () => "ran"), "ran");
  const old = new Date(Date.now() - 11 * 60_000);
  await utimes(path(1), old, old);
  assert.equal(await run(), "ran");
  assert.equal(await run(), "ran");
  await assert.rejects(withLaserLock("10.0.0.1", options, async () => { throw new Error("failed inside"); }), /failed inside/);
  assert.equal(await run(), "ran");
  assert.deepEqual((await readdir(folder)).filter(name => name.includes("10.0.0.1")), ["m2-busy-10.0.0.1.lock-5"]);
});

test("never runs two at once, however many find the same abandoned lock", async () => {
  const gone = execFileSync(process.execPath, ["-p", "process.pid"]);
  let ran = 0;
  for (let round = 0; round < 40; round++) {
    const folder = await mkdtemp(join(dir, "race-"));
    await writeFile(join(folder, "m2-busy-10.0.0.1.lock-1"), gone);
    let running = 0;
    await Promise.allSettled(Array.from({ length: 20 }, async (_, i) => {
      await new Promise(resolve => setTimeout(resolve, i % 4));
      await withLaserLock("10.0.0.1", { storePath: join(folder, "m2.json") }, async () => {
        ran++;
        assert.equal(++running, 1);
        await new Promise(resolve => setTimeout(resolve, round % 3));
        assert.equal(running--, 1);
      });
    })).then(results => results.forEach(result => {
      if (result.status === "rejected") assert.match(String(result.reason), /already being given a job/);
    }));
  }
  assert.ok(ran >= 40, String(ran));
});

test("renews a lock for as long as it is held", async t => {
  const folder = await mkdtemp(join(dir, "renew-"));
  const path = join(folder, "m2-busy-10.0.0.1.lock-1");
  t.mock.timers.enable({ apis: ["setInterval"] });
  await withLaserLock("10.0.0.1", { storePath: join(folder, "m2.json") }, async () => {
    const old = new Date(Date.now() - 11 * 60_000);
    await utimes(path, old, old);
    t.mock.timers.tick(60_000);
    for (let tries = 0; (await stat(path)).mtimeMs < Date.now() - 60_000; tries++) {
      assert.ok(tries < 100, "not renewed");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  });
});

test("follows a job to its end, remembers it, and can plan it again", async () => {
  const m2 = await fakeM2();
  try {
    const sheet = { ...material, sheet: "ply 1" };
    const layers: Layer[] = [{ kind: "cut", svgPath: join(dir, "plate.svg"), ...settings }];
    const { planId } = await planM2Job({ ...place(), material: sheet, layers }, m2.options);
    const { jobId } = await loadM2Job({ planId, ...spot }, m2.options);
    assert.equal((await watchM2Job({ waitSeconds: 0 }, m2.options)).over, false);
    m2.laser.state = "WorkPlay";
    const running = await watchM2Job({ waitSeconds: 30 }, m2.options);
    assert.deepEqual([running.over, running.jobId, "justStarted" in running], [false, jobId, true]);
    assert.ok("expectedEndAt" in running && Date.parse(running.expectedEndAt!) > Date.now());
    assert.ok(!("justStarted" in await watchM2Job({ waitSeconds: 0 }, m2.options)));
    await assert.rejects(closeUpM2Job({}, m2.options), /isn't known to have finished/);
    assert.equal((await pauseM2Job({}, m2.options)).paused, true);
    assert.ok(!m2.requests.some(r => /START|RESUME/.test(JSON.stringify(r))));
    m2.laser.state = "Idle";
    m2.laser.count++;
    const done = await watchM2Job({ waitSeconds: 5 }, m2.options);
    assert.deepEqual([done.over, "outcome" in done && done.outcome], [true, "finished"]);
    // Timed from what was seen, not from the laser's singleTime.
    assert.ok("tookSeconds" in (await listJobs(m2.options))[0]! === "tookSeconds" in done);
    assert.ok(!m2.requests.some(r => /camera/.test(r.url)), "finishing is reported before any photo");
    const [remembered] = await listJobs(m2.options);
    const { photos, host: _, jobId: photographed, name: __, ...closeUp } = await closeUpM2Job({}, m2.options);
    assert.equal(photographed, jobId);
    assert.deepEqual(closeUp, { taken: true, markedMm: { left: 10, top: 20, right: 40, bottom: 40 }, surfaceAboveBaseMm: remembered!.surfaceMm, showsWholeArea: false });
    assert.deepEqual([photos.length, (await readFile(photos[0]!)).equals(picture)], [1, true]);
    assert.deepEqual(m2.laser.at, { x: 0, y: 0, z: 0 });
    assert.ok(Math.abs(remembered!.surfaceMm! - 3) < 1, String(remembered!.surfaceMm));
    assert.deepEqual([remembered!.id, remembered!.outcome, remembered!.area], [jobId, "finished", { left: 5, top: 5, right: 35, bottom: 25 }]);

    // The next job goes beside it, and planning on top of it warns.
    const search = { material: sheet, widthMm: 30, heightMm: 20, marginMm: 3, corner: "top-left" as const, avoid: [] };
    assert.deepEqual(await findSpot(search, m2.options), { found: true, leftMm: 43, topMm: 18, areasAvoided: 1 });
    assert.equal((await findSpot({ ...search, widthMm: 292 }, m2.options)).found, false);
    const again = await repeatM2Job({ ...place(), jobId, material: sheet }, m2.options);
    assert.match(again.warnings!.join(), /earlier job/);
    assert.equal((await repeatM2Job({ ...place(), jobId, leftMm: 43, topMm: 18, material: sheet }, m2.options)).warnings, undefined);
    await loadM2Job({ planId: again.planId, ...spot }, m2.options);
    await cancelM2Job({}, m2.options);
    assert.equal((await listJobs(m2.options))[0]!.outcome, "never started");
  } finally {
    await m2.stop();
  }
});

test("finds narrow gaps, from whichever corner", async () => {
  const options = { storePath: join(dir, "spots", "m2.json") };
  const sheet = { ...material, widthMm: 30, heightMm: 10, leftMm: 6, topMm: 16 };
  const avoid = [{ leftMm: 0, topMm: 0, widthMm: 0.2, heightMm: 10 }, { leftMm: 10.7, topMm: 0, widthMm: 19.3, heightMm: 10 }];
  const find = (more: object) => findSpot({ material: sheet, widthMm: 10, heightMm: 10, marginMm: 0, corner: "top-left", avoid, ...more }, options);
  assert.deepEqual([(await find({})).leftMm, (await find({ corner: "bottom-right" })).leftMm], [6.2, 6.7]);
  assert.equal((await find({ widthMm: 10.6 })).found, false);
  assert.deepEqual(await find({ avoid: [], corner: "bottom-right", heightMm: 4 }), { found: true, leftMm: 26, topMm: 22, areasAvoided: 0 });
});

test("tells a stopped job from a finished one", async () => {
  const m2 = await fakeM2();
  try {
    await loadM2Job({ planId: (await plan()).planId, ...spot }, m2.options);
    m2.laser.state = "WorkPlay";
    await watchM2Job({ waitSeconds: 0 }, m2.options);
    m2.laser.state = "Idle";
    const result = await watchM2Job({ waitSeconds: 5 }, m2.options);
    assert.equal("outcome" in result && result.outcome, "stopped early");
  } finally {
    await m2.stop();
  }
});

test("times a job from the start and end it saw, and only then", async () => {
  const m2 = await fakeM2();
  try {
    for (const watched of [true, false]) {
      await loadM2Job({ planId: (await plan()).planId, ...spot }, m2.options);
      if (watched) await watchM2Job({ waitSeconds: 0 }, m2.options);
      m2.laser.state = "WorkPlay";
      const started = await watchM2Job({ waitSeconds: 0 }, m2.options);
      assert.equal("note" in started, !watched);
      setTimeout(() => Object.assign(m2.laser, { state: "Idle", count: m2.laser.count + 1 }), 1500);
      const done = await watchM2Job({ waitSeconds: 10 }, m2.options);
      const took = "tookSeconds" in done ? done.tookSeconds : undefined;
      if (watched) assert.ok(took! >= 1 && took! <= 3, String(took)); else assert.equal(took, undefined);
    }
  } finally {
    await m2.stop();
  }
});

test("says close-ups aren't possible when the lid is open", async () => {
  const m2 = await fakeM2();
  try {
    const { planId } = await plan();
    await loadM2Job({ planId, ...spot }, m2.options);
    m2.laser.state = "WorkPlay";
    await watchM2Job({ waitSeconds: 0 }, m2.options);
    Object.assign(m2.laser, { state: "Idle", lidOpen: true, count: m2.laser.count + 1 });
    const before = m2.requests.length;
    assert.ok("next" in await watchM2Job({ waitSeconds: 0 }, m2.options));
    const closeUp = await closeUpM2Job({}, m2.options);
    assert.ok(!m2.requests.slice(before).some(r => /absolute-move|camera/.test(JSON.stringify(r))));
    assert.equal(closeUp.taken, false);
    assert.match(closeUp.why!, /lid is open/);
  } finally {
    await m2.stop();
  }
});

test("doesn't claim a job never ran when it only wasn't seen running", async () => {
  const m2 = await fakeM2();
  try {
    const sheet = { ...material, sheet: "ply 2" };
    const { planId } = await planM2Job({ ...place(), material: sheet, layers: [{ kind: "cut", svgPath: join(dir, "plate.svg"), ...settings }] }, m2.options);
    await loadM2Job({ planId, ...spot }, m2.options);
    m2.laser.state = "Idle";
    const result = await watchM2Job({ waitSeconds: 0 }, m2.options);
    assert.equal("outcome" in result && result.outcome, "unknown");
    assert.equal((await findSpot({ material: sheet, widthMm: 30, heightMm: 20, marginMm: 3, corner: "top-left", avoid: [] }, m2.options)).areasAvoided, 1);
  } finally {
    await m2.stop();
  }
});

test("cuts holes before the outline around them across cut steps", async () => {
  const path = join(dir, "nested-cuts.svg");
  const square = (x: number, size: number, color: string) => `<path fill="none" stroke="${color}" d="M${x} ${x}h${size}v${size}h-${size}z"/>`;
  const cuts = async (...colors: string[]) => (await readLayers(colors.map((color, i) =>
    ({ kind: "cut" as const, svgPath: path, color, powerPercent: 90 + i, speedMmS: 5, passes: 1 })))).job
    .map(({ settings, lines }) => [settings.powerPercent, lines.map(line => boxOf([line]).left)]);
  await writeFile(path, svg(square(1, 40, "red") + square(5, 20, "blue") + square(10, 5, "red")));
  assert.deepEqual(await cuts("red", "blue"), [[90, [10]], [91, [5]], [90, [1]]]);
  await writeFile(path, svg(square(1, 5, "red") + square(20, 5, "blue") + square(30, 5, "red")));
  assert.deepEqual(await cuts("red", "blue"), [[90, [1, 30]], [91, [20]]]);
});

test("remembers one setting per material, thickness and kind", async () => {
  const options = { storePath: join(dir, "settings", "m2.json") };
  const entry = { material: "Plywood", thicknessMm: 3, kind: "engrave" as const, powerPercent: 50, speedMmS: 240, passes: 1 };
  assert.equal((await saveSettings(entry, options)).replaced, null);
  assert.equal((await saveSettings({ ...entry, material: "plywood", speedMmS: 200 }, options)).replaced?.speedMmS, 240);
  assert.deepEqual((await listSettings(options)).map(({ speedMmS }) => speedMmS), [200]);
  const names = Array.from({ length: 8 }, (_, i) => `wood ${i}`);
  await Promise.all(names.map(material => saveSettings({ ...entry, material }, options)));
  assert.deepEqual((await listSettings(options)).map(({ material }) => material), ["plywood", ...names]);
});

test("finds bed positions in a photo and draws the job on it", async () => {
  const camera = readCamera(lens, position);
  assert.deepEqual(toPhoto(camera, [216, 169.5]).map(Math.round), [1296, 972]);
  // 75 mm right of the middle: 0.5 of the distance, pushed out by 0.1 * 0.25.
  assert.ok(Math.abs(toPhoto(camera, [291, 169.5])[0] - (1296 + 900 * 0.5 * 1.025)) < 0.01);
  assert.ok(toPhoto(camera, [291, 169.5], 10)[0] > toPhoto(camera, [291, 169.5])[0], "higher material looks further out");
  const m2 = await fakeM2();
  try {
    const { planId } = await plan();
    const [photoPath, overlayPath] = [join(dir, "bed.jpg"), join(dir, "bed.svg")];
    await photoM2({ photoPath, planId, overlayPath }, m2.options);
    assert.deepEqual(await readFile(photoPath), picture);
    assert.match(await readFile(overlayPath, "utf8"), /data:image\/jpeg;base64.*<path d="M/);
    assert.ok(!m2.urls().some(url => /move|home|measure|upload|parameter|control/.test(url)));
  } finally {
    await m2.stop();
  }
});

test("films a job from the button press until it ends", async () => {
  const m2 = await fakeM2({ state: "WorkReady" });
  try {
    const videoPath = join(dir, "job.mp4");
    setTimeout(() => { m2.laser.state = "WorkPlay"; }, 700);
    const film = await filmM2Job({ videoPath, maxSeconds: 20 }, m2.options);
    assert.equal(film.jobStarted, true);
    assert.equal(film.stateAtEnd, "Idle");
    assert.deepEqual([film.width, film.height], [1600, 1200]);
    const file = await readFile(videoPath);
    assert.equal(file.toString("latin1", 4, 8), "ftyp");
    const offset = file.readUInt32BE(file.indexOf("stco") + 12);
    assert.equal(file.toString("latin1", offset - 4, offset), "mdat");
    await assert.rejects(filmM2Job({ videoPath: join(dir, "none.mp4"), maxSeconds: 5 }, m2.options), /No job is loaded/);
    m2.laser.state = "WorkReady";
    await assert.rejects(filmM2Job({ videoPath: join(dir, "none.mp4"), maxSeconds: 1 }, m2.options), /wasn't started in time/);
    assert.throws(() => toMp4([{ atMs: 0, data: delta }]), /no usable video/);
  } finally {
    await m2.stop();
  }
});

test("takes several close-ups of a large job, and stops if the lid opens", async () => {
  assert.deepEqual(closeUpSpots({ left: 85, top: 25, right: 123, bottom: 33 }), { spots: [[31, 19]], all: true });
  const wide = closeUpSpots({ left: 20, top: 10, right: 200, bottom: 200 });
  assert.deepEqual([wide.spots.length, wide.all], [4, true]);
  const whole = closeUpSpots({ left: 0, top: 0, right: 432, bottom: 339 });
  assert.deepEqual([whole.spots.length, whole.all], [6, false]);
  assert.ok(whole.spots.every(([x, y]) => x >= 0 && x <= 426 && y >= 0 && y <= 320));

  const m2 = await fakeM2({ openLidAtPhoto: true });
  try {
    await loadM2Job({ planId: (await plan()).planId, ...spot }, m2.options);
    m2.laser.state = "WorkPlay";
    await watchM2Job({ waitSeconds: 0 }, m2.options);
    Object.assign(m2.laser, { state: "Idle", count: m2.laser.count + 1 });
    await watchM2Job({ waitSeconds: 0 }, m2.options);
    const before = m2.requests.length;
    const opened = await closeUpM2Job({}, m2.options);
    const moves = m2.requests.slice(before).filter(r => /absolute-move/.test(r.url)).length;
    assert.deepEqual([opened.taken, opened.photos.length, moves], [false, 1, 1]);
    assert.match(opened.why!, /lid is open/);
  } finally {
    await m2.stop();
  }
});
