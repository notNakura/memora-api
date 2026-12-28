// Turns an uploaded photo into one that is safe to keep and to send to other phones (RF-05): its real type is read from
// its bytes, and the file is written again with only what is needed to draw it. Location, camera, thumbnails, comments,
// color profiles and whatever follows the end of the image are left behind. The pixels are not compressed again.
import { crc32, createInflate } from 'node:zlib';
import { ApiError } from '../http/errors.js';

/** Of each side. A small file can unfold into an image that no phone has memory for. */
export const MAX_SIDE = 2560;
/** A progressive JPEG has about ten; each one makes the phone go over the whole image. */
const MAX_SCANS = 100;

export type CleanImage = { mimeType: 'image/jpeg' | 'image/png'; width: number; height: number; data: Buffer };

const invalid = () => new ApiError(400, 'IMAGE_INVALID', 'La imagen está dañada o incompleta. Elige otra.');

function assertSize(width: number, height: number) {
  if (!width || !height) throw invalid();
  if (width > MAX_SIDE || height > MAX_SIDE) {
    throw new ApiError(400, 'IMAGE_DIMENSIONS', `La imagen puede medir hasta ${MAX_SIDE} píxeles por lado.`);
  }
}

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');

export async function sanitizeImage(file: unknown): Promise<CleanImage> {
  if (Buffer.isBuffer(file)) {
    if (file.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return cleanJpeg(file);
    if (file.subarray(0, 8).equals(PNG_SIGNATURE)) return cleanPng(file);
  }
  throw new ApiError(415, 'IMAGE_TYPE', 'Elige una imagen JPEG o PNG.');
}

// JPEG: a list of segments (0xFF, marker, length, body); the compressed image follows each SOS.
const [SOI, EOI, SOS, DQT, DHT, DRI] = [0xd8, 0xd9, 0xda, 0xdb, 0xc4, 0xdd];
const [APP0, APP1, APP14, APP15, COMMENT] = [0xe0, 0xe1, 0xee, 0xef, 0xfe];
/** Baseline, extended and progressive: the ones phones can draw. */
const FRAMES = [0xc0, 0xc1, 0xc2];

const segment = (marker: number, body: Buffer) => {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([head, body]);
};

function cleanJpeg(file: Buffer): CleanImage {
  const kept: Buffer[] = [];
  const quantization = new Set<number>();
  let frame: { width: number; height: number; colors: number; tables: number[] } | null = null;
  let orientation: number | null = null;
  let colorTransform: number | null = null;
  let hasHuffman = false;
  let scans = 0;
  let at = 2;
  for (;;) {
    if (file[at] !== 0xff) throw invalid();
    while (file[at] === 0xff) at += 1;
    const marker = file[at];
    if (marker === EOI) break; // whatever comes later is not part of the image
    const length = at + 3 <= file.length ? file.readUInt16BE(at + 1) : 0;
    const end = at + 1 + length;
    if (length < 2 || end > file.length) throw invalid();
    const body = file.subarray(at + 3, end);
    at = end;
    if (marker >= APP0 && marker <= APP15) {
      if (marker === APP1) orientation ??= exifOrientation(body);
      // Without it a decoder may guess the wrong colors.
      if (marker === APP14 && body.length >= 12 && body.toString('latin1', 0, 5) === 'Adobe') colorTransform = body[11];
      continue;
    }
    if (marker === COMMENT) continue;
    if (marker === DQT) {
      for (const id of tableIds(body, 1, () => 64)) quantization.add(id);
    } else if (marker === DHT) {
      tableIds(body, 17, (table) => table.subarray(1, 17).reduce((sum, n) => sum + n, 0));
      hasHuffman = true;
    } else if (FRAMES.includes(marker)) {
      const colors = body[5];
      if (frame || body.length !== 6 + 3 * colors || body[0] !== 8 || (colors !== 1 && colors !== 3)) throw invalid();
      const tables = Array.from({ length: colors }, (_, i) => body[8 + 3 * i]);
      frame = { height: body.readUInt16BE(1), width: body.readUInt16BE(3), colors, tables };
      assertSize(frame.width, frame.height);
    } else if (marker === SOS) {
      scans += 1;
      if (!frame || !hasHuffman || !frame.tables.every((id) => quantization.has(id))) throw invalid();
      if (body.length !== 4 + 2 * body[0] || scans > MAX_SCANS) throw invalid();
      at = endOfScan(file, end);
      if (at === end) throw invalid();
      kept.push(segment(marker, body), file.subarray(end, at));
      continue;
    } else if (marker !== DRI || body.length !== 2) {
      throw invalid();
    }
    kept.push(segment(marker, body));
  }
  if (!frame || !scans) throw invalid();
  const head = [Buffer.from([0xff, SOI])];
  if (orientation && orientation > 1) head.push(segment(APP1, exifWith(orientation)));
  if (colorTransform !== null && frame.colors === 3) {
    head.push(segment(APP14, Buffer.from([...Buffer.from('Adobe'), 0, 100, 0, 0, 0, 0, colorTransform])));
  }
  // From 5 on, the photo is shown lying on its side.
  const [width, height] = orientation && orientation >= 5 ? [frame.height, frame.width] : [frame.width, frame.height];
  return { mimeType: 'image/jpeg', width, height, data: Buffer.concat([...head, ...kept, Buffer.from([0xff, EOI])]) };
}

/** Ids of the tables of a segment, which must fill it exactly. `head` counts the byte with the id. */
function tableIds(body: Buffer, head: number, sizeOf: (table: Buffer) => number): number[] {
  const ids: number[] = [];
  for (let at = 0; at < body.length; ) {
    const [high, id] = [body[at] >> 4, body[at] & 15];
    const size = sizeOf(body.subarray(at));
    // In a DQT the high half says that its values take two bytes.
    at += head + (head === 1 ? size * (high + 1) : size);
    if (high > 1 || id > 3 || at > body.length) throw invalid();
    ids.push(id);
  }
  return ids;
}

/** Position of the marker after the compressed data, where 0xFF is followed by 0 or by a restart mark. */
function endOfScan(file: Buffer, start: number): number {
  for (let at = file.indexOf(0xff, start); at !== -1 && at + 1 < file.length; ) {
    const next = file[at + 1];
    if (next !== 0 && next !== 0xff && (next < 0xd0 || next > 0xd7)) return at;
    at = file.indexOf(0xff, next === 0xff ? at + 1 : at + 2);
  }
  throw invalid();
}

/** 1 to 8, or null if this APP1 does not say it. */
function exifOrientation(body: Buffer): number | null {
  if (body.toString('latin1', 0, 6) !== 'Exif\0\0') return null;
  const tiff = body.subarray(6);
  const little = tiff.toString('latin1', 0, 2) === 'II';
  const u16 = (at: number) => (at + 2 > tiff.length ? 0 : little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  if (tiff.length < 8) return null;
  const directory = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  const entries = u16(directory);
  for (let at = directory + 2; at < directory + 2 + entries * 12 && at < tiff.length; at += 12) {
    if (u16(at) !== 0x0112) continue;
    const value = u16(at + 8);
    return value >= 1 && value <= 8 ? value : null;
  }
  return null;
}

/** An Exif block with the orientation and nothing else: turning the pixels would mean compressing them again. */
const exifWith = (orientation: number) =>
  Buffer.from([...Buffer.from('Exif\0\0MM\0*'), 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]);

// PNG: a list of chunks (length, type, body, checksum).
/** Color type -> values per pixel and bits each one may take. */
const PNG_COLORS: Record<number, { channels: number; depths: number[] }> = {
  0: { channels: 1, depths: [1, 2, 4, 8, 16] },
  2: { channels: 3, depths: [8, 16] },
  3: { channels: 1, depths: [1, 2, 4, 8] },
  4: { channels: 2, depths: [8, 16] },
  6: { channels: 4, depths: [8, 16] },
};
/** First column and row, and steps, of each pass of an interlaced image. */
const PASSES = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

const chunk = (type: string, body: Buffer) => {
  const out = Buffer.alloc(body.length + 12);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, 'latin1');
  body.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, body.length + 8)), body.length + 8);
  return out;
};

async function cleanPng(file: Buffer): Promise<CleanImage> {
  const chunks: Record<string, Buffer> = {};
  const compressed: Buffer[] = [];
  for (let at = 8, first = true; !chunks.IEND; first = false) {
    const length = at + 12 <= file.length ? file.readUInt32BE(at) : Infinity;
    const end = at + 12 + length;
    if (end > file.length || crc32(file.subarray(at + 4, end - 4)) !== file.readUInt32BE(end - 4)) throw invalid();
    const type = file.toString('latin1', at + 4, at + 8);
    const body = file.subarray(at + 8, end - 4);
    at = end;
    if (first !== (type === 'IHDR')) throw invalid();
    if (type === 'IDAT') {
      compressed.push(body);
    } else if (['IHDR', 'PLTE', 'tRNS', 'IEND'].includes(type)) {
      if (chunks[type] || (type !== 'IEND' && compressed.length)) throw invalid();
      chunks[type] = body;
    } else if (type[0] < 'a') {
      throw invalid(); // it cannot be drawn without a part that the format does not define
    }
  }
  const { IHDR: header, PLTE: palette, tRNS: transparency } = chunks;
  if (header.length !== 13 || header[10] || header[11] || header[12] > 1) throw invalid();
  const [width, height, depth, colorType] = [header.readUInt32BE(0), header.readUInt32BE(4), header[8], header[9]];
  const color = PNG_COLORS[colorType];
  if (!color?.depths.includes(depth)) throw invalid();
  assertSize(width, height);
  const isPaletteValid = palette ? palette.length > 0 && palette.length <= 768 && palette.length % 3 === 0 : colorType !== 3;
  if (!isPaletteValid || (palette && color.channels < 3 && colorType !== 3)) throw invalid();
  if (transparency) {
    const fits = colorType === 3 ? transparency.length <= palette.length / 3 : transparency.length === color.channels * 2;
    if (!fits || colorType > 3) throw invalid();
  }

  const passes = header[12] ? PASSES : [[0, 0, 1, 1]];
  const expected = passes.reduce((total, [x, y, stepX, stepY]) => {
    const [columns, rows] = [Math.ceil((width - x) / stepX), Math.ceil((height - y) / stepY)];
    return columns > 0 && rows > 0 ? total + rows * (1 + Math.ceil((columns * color.channels * depth) / 8)) : total;
  }, 0);
  const pixels = Buffer.concat(compressed);
  const used = await compressedLength(pixels, expected);
  const parts = [PNG_SIGNATURE, chunk('IHDR', header)];
  if (palette) parts.push(chunk('PLTE', palette));
  if (transparency) parts.push(chunk('tRNS', transparency));
  parts.push(chunk('IDAT', pixels.subarray(0, used)), chunk('IEND', Buffer.alloc(0)));
  return { mimeType: 'image/png', width, height, data: Buffer.concat(parts) };
}

/** How many bytes hold the image: they must unfold into `expected` bytes. It stops as soon as there is one more. */
async function compressedLength(pixels: Buffer, expected: number): Promise<number> {
  const inflate = createInflate({ chunkSize: 256 * 1024 });
  let size = 0;
  try {
    inflate.end(pixels);
    for await (const part of inflate) {
      size += (part as Buffer).length;
      if (size > expected) break; // leaving the loop closes the stream
    }
  } catch {
    throw invalid();
  }
  if (size !== expected) throw invalid();
  return inflate.bytesWritten;
}
