import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { encodeFrame, encodePayload, pairM2, splitFrames } from "../src/m2-direct.js";
import { boxOf, buildGcode, checkGcode, placeSvg, type Point } from "../src/m2-job.js";
import { readCamera, toPhoto } from "../src/m2-camera.js";
import { cancelM2Job, filmM2Job, loadM2Job, photoM2, planM2Job } from "../src/m2-send.js";
import { toMp4 } from "../src/mp4.js";

const calibration = { offsetX: 0.365405, offsetY: 0.819409, maxDistance: 31.1965 };
const settings = { operation: "cut" as const, powerPercent: 100, speedMmS: 8, passes: 1 };
const svg = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="50mm" height="50mm" viewBox="0 0 50 50">${body}</svg>`;
const plate = svg('<rect x="5" y="5" width="30" height="20" rx="3"/><circle cx="20" cy="15" r="4"/>');

test("a job has the commands, offsets and focus height a real 20W cut had", () => {
  const line: Point[] = [[179.989405, 154.049409], [190, 160], [179.989405, 154.049409]];
  const commands = buildGcode([line], settings, calibration, 17.111).split("\n").filter(l => l && !l.startsWith("#"));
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
  assert.throws(() => placeSvg(svg('<rect width="9" height="9" rx="2" ry="2"/><rect width="9" height="9" ry="2"/>'), 0, 0), /rx and ry/);
});

test("the safety check refuses a job that was changed", () => {
  const lines = placeSvg(plate, 10, 20);
  const gcode = buildGcode(lines, settings, calibration, 25);
  const check = (text: string) => () => checkGcode(text, lines, settings, calibration, 25);
  check(gcode)();
  assert.throws(check(gcode.replace(/S1000F480/, "S1000F60")), /wrong speed/);
  assert.throws(check(gcode.replace(/S1000F480/, "S900F480")), /wrong power/);
  assert.throws(check(gcode.replace(/G1X[\d.]+Y[\d.]+\n/, "G1X200Y200\n")), /outside the design/);
  assert.throws(check(gcode.replace(/G0Z[\d.]+/, "G0Z30")), /focus height/);
  assert.throws(check(gcode.replace(/(G0X[\d.]+Y[\d.]+)/, "$1S1000F480")), /travel move/);
  assert.throws(check(gcode.replace(/S1000F480/, "")), /without its power/);
  assert.throws(check(gcode.replace("M9064 B3", "M9999 B3")), /unexpected command/);
  assert.throws(check(gcode.replace("# motion_start\n", "# motion_start ")), /inside a comment/);
  assert.throws(check(gcode.replace("G1 Z0 F1200 S0\n", "")), /beam off/);
  assert.throws(() => checkGcode(gcode, placeSvg(plate, 10, 2), settings, calibration, 25), /past where the beam/);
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
type Faults = { state?: string; lidOpen?: boolean; head?: string; distance?: number; damage?: boolean; refuseJob?: boolean; refuseCancel?: boolean; openLidAfterMeasuring?: boolean };

/** A stand-in for the M2 that moves, measures, takes files and holds jobs the way the real one was seen to. */
async function fakeM2(faults: Faults = {}) {
  const requests: Request[] = [];
  const laser = { state: faults.state ?? "Idle", lidOpen: faults.lidOpen ?? false, at: { x: 0, y: 0 }, measuredAt: { x: 0, y: 0 }, file: Buffer.alloc(0), started: false };
  const calibrationFile = Buffer.from(JSON.stringify({ maxZVDistance: 31.1965, touch_offset_x: 0.365405, touch_offset_y: 0.819409 }));
  const server = createServer(tls);
  const sockets = new WebSocketServer({ server });
  let main: WebSocket;
  let files: WebSocket;
  let video: WebSocket;
  let filming: NodeJS.Timeout | undefined;
  let upload: Request["data"] | undefined;
  const notice = (name: string, info: unknown) => setTimeout(() => main.send(encodeFrame({ type: "request", method: "NOTIFY", params: {}, data: [{ info, level: "NOTICE", name }] })), 5);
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
      case "/v1/platform/camera/snap": return { code: 0, data: { filename: "/tmp/far.jpg" } };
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
        if (params.action === "CANCEL") laser.state = "Idle"; else laser.started = true;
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
    else main = socket;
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
  const options = { storePath: join(dir, `store-${(server.address() as AddressInfo).port}.json`), port: (server.address() as AddressInfo).port };
  await pairM2({ host: "127.0.0.1", waitSeconds: 10 }, options);
  requests.length = 0;
  return {
    laser, requests, options, urls: () => requests.map(r => r.url),
    stop: async () => { clearInterval(filming); sockets.clients.forEach(c => c.terminate()); await new Promise(resolve => server.close(resolve)); }
  };
}

const plan = () => planM2Job({ svgPath: join(dir, "plate.svg"), previewPath: join(dir, `preview-${++planned}.svg`), leftMm: 10, topMm: 20, ...settings });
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
    checkGcode(file, placeSvg(plate, 10, 20), settings, calibration, 27.236);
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
  await assert.rejects(planM2Job({ svgPath: join(dir, "plate.svg"), previewPath: join(dir, "far.svg"), leftMm: 420, topMm: 20, ...settings }), /past where the beam/);
  await assert.rejects(readFile(join(dir, "far.svg")), /ENOENT/);
});

test("a mark can't be strong enough to cut, and only a cut needs the base plate covered", async () => {
  const mark = { operation: "mark" as const, powerPercent: 20, speedMmS: 80, passes: 1 };
  const place = { svgPath: join(dir, "plate.svg"), leftMm: 10, topMm: 20 };
  await assert.rejects(planM2Job({ ...place, ...settings, operation: "mark", previewPath: join(dir, "strong.svg") }), /too strong for a mark/);
  const m2 = await fakeM2();
  try {
    const uncovered = { measureXMm: 30, measureYMm: 35 };
    await assert.rejects(loadM2Job({ planId: (await plan()).planId, ...uncovered }, m2.options), /needs a laser-safe pad/);
    assert.equal(m2.requests.length, 0);
    const { planId } = await planM2Job({ ...place, ...mark, previewPath: join(dir, "mark.svg") });
    assert.equal((await loadM2Job({ planId, ...uncovered }, m2.options)).loaded, true);
    assert.deepEqual([...new Set(m2.laser.file.toString().match(/S\d+F\d+/g))], ["S200F4800"]);
  } finally {
    await m2.stop();
  }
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
