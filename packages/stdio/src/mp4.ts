/** Wraps H.264 video from the laser's camera in an MP4 file, without re-encoding it. */
const u8 = (...values: number[]) => Buffer.from(values);
const u16 = (value: number) => { const b = Buffer.alloc(2); b.writeUInt16BE(value); return b; };
const u32 = (value: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(value); return b; };
const box = (type: string, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(body.length + 8), Buffer.from(type, "latin1"), body]);
};
const full = (type: string, flags: number, ...parts: Buffer[]) => box(type, u32(flags), ...parts);

/** Split a chunk of H.264 at its start codes. */
export function splitNals(data: Buffer): Buffer[] {
  const starts: [at: number, body: number][] = [];
  for (let i = 0; i + 3 <= data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      starts.push([i > 0 && data[i - 1] === 0 ? i - 1 : i, i + 3]);
      i += 2;
    }
  }
  return starts.map(([, body], i) => data.subarray(body, starts[i + 1]?.[0])).filter(nal => nal.length);
}

function frameSize(sps: Buffer): { width: number; height: number } {
  // Drop the escape bytes, then read the header's variable-length numbers.
  const bytes: number[] = [];
  for (let i = 1; i < sps.length; i++) if (!(sps[i] === 3 && sps[i - 1] === 0 && sps[i - 2] === 0)) bytes.push(sps[i]!);
  let at = 24;
  const bit = () => { const value = bytes[at >> 3]! >> (7 - (at & 7)) & 1; at++; return value; };
  const number = () => { let zeros = 0; while (!bit() && zeros < 32) zeros++; let value = 1; while (zeros--) value = value * 2 + bit(); return value - 1; };
  number();
  let chroma = 1;
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128].includes(bytes[0]!)) {
    chroma = number();
    if (chroma === 3) bit();
    number(); number(); bit();
    if (bit()) throw new Error("The camera's video uses a format this can't save.");
  }
  number();
  const order = number();
  if (order === 0) number();
  else if (order === 1) { bit(); number(); number(); for (let n = number(); n > 0; n--) number(); }
  number(); bit();
  const [across, down] = [number() + 1, number() + 1];
  const fields = 2 - bit();
  if (fields === 2) bit();
  bit();
  const crop = bit() ? [number(), number(), number(), number()] : [0, 0, 0, 0];
  const [cropX, cropY] = [chroma === 1 || chroma === 2 ? 2 : 1, (chroma === 1 ? 2 : 1) * fields];
  return { width: across * 16 - (crop[0]! + crop[1]!) * cropX, height: down * 16 * fields - (crop[2]! + crop[3]!) * cropY };
}

export type VideoChunk = { atMs: number; data: Buffer };

export function toMp4(chunks: VideoChunk[]): { file: Buffer; width: number; height: number; seconds: number } {
  let sps: Buffer | undefined;
  let pps: Buffer | undefined;
  const frames: { atMs: number; data: Buffer; key: boolean }[] = [];
  for (const { atMs, data } of chunks) {
    const picture: Buffer[] = [];
    let key = false;
    for (const nal of splitNals(data)) {
      const type = nal[0]! & 31;
      if (type === 7) sps ??= nal;
      else if (type === 8) pps ??= nal;
      else if (type === 1 || type === 5) { picture.push(u32(nal.length), nal); key ||= type === 5; }
    }
    // Nothing can be shown before the first complete picture.
    if (picture.length && (frames.length || key)) frames.push({ atMs, data: Buffer.concat(picture), key });
  }
  if (!sps || !pps || frames.length < 2) throw new Error("The camera sent no usable video.");
  const { width, height } = frameSize(sps);
  const times = frames.map((frame, i) => Math.max(1, Math.round((frames[i + 1]?.atMs ?? frame.atMs + 40) - frame.atMs)));
  const duration = times.reduce((a, b) => a + b, 0);
  const matrix = Buffer.concat([0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].map(u32));
  const zeros = (count: number) => Buffer.alloc(count);
  const avcC = box("avcC", u8(1, sps[1]!, sps[2]!, sps[3]!, 0xff, 0xe1), u16(sps.length), sps, u8(1), u16(pps.length), pps);
  const avc1 = box("avc1", zeros(6), u16(1), zeros(16), u16(width), u16(height), u32(0x480000), u32(0x480000), zeros(4), u16(1),
    zeros(32), u16(24), u16(0xffff), avcC);
  const keys = frames.flatMap((frame, i) => frame.key ? [u32(i + 1)] : []);
  const ftyp = box("ftyp", Buffer.from("isom"), u32(512), Buffer.from("isomavc1mp41"));
  const moov = (dataAt: number) => box("moov",
    full("mvhd", 0, u32(0), u32(0), u32(1000), u32(duration), u32(0x10000), u16(0x100), zeros(10), matrix, zeros(24), u32(2)),
    box("trak",
      full("tkhd", 3, u32(0), u32(0), u32(1), u32(0), u32(duration), zeros(16), matrix, u32(width * 65536), u32(height * 65536)),
      box("mdia",
        full("mdhd", 0, u32(0), u32(0), u32(1000), u32(duration), u16(0x55c4), u16(0)),
        full("hdlr", 0, u32(0), Buffer.from("vide"), zeros(12), Buffer.from("Video\0")),
        box("minf", full("vmhd", 1, zeros(8)), box("dinf", full("dref", 0, u32(1), full("url ", 1))),
          box("stbl",
            full("stsd", 0, u32(1), avc1),
            full("stts", 0, u32(times.length), ...times.map(time => Buffer.concat([u32(1), u32(time)]))),
            full("stss", 0, u32(keys.length), ...keys),
            full("stsc", 0, u32(1), u32(1), u32(frames.length), u32(1)),
            full("stsz", 0, u32(0), u32(frames.length), ...frames.map(frame => u32(frame.data.length))),
            full("stco", 0, u32(1), u32(dataAt)))))));
  const dataAt = ftyp.length + moov(0).length + 8;
  return { file: Buffer.concat([ftyp, moov(dataAt), box("mdat", ...frames.map(frame => frame.data))]), width, height, seconds: duration / 1000 };
}
