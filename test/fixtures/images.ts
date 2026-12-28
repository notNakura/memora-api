// Images made by code, for the upload suites. Real decoders open them.
import { crc32, deflateSync } from 'node:zlib';

const u16 = (n: number) => [n >> 8, n & 255];
const ascii = (text: string) => [...Buffer.from(text, 'latin1')];

export const segment = (marker: number, body: number[]) => Buffer.from([0xff, marker, ...u16(body.length + 2), ...body]);

/** Exif as a phone writes it: orientation, camera, and where the photo was taken. */
export function exif(orientation: number, little = false) {
  const n16 = (n: number) => (little ? u16(n).reverse() : u16(n));
  const n32 = (n: number) => (little ? [...u16(n & 0xffff).reverse(), ...u16(n >>> 16).reverse()] : [...u16(n >>> 16), ...u16(n & 0xffff)]);
  const secret = ascii('GPS 9.9N 67.3W CamaraX\0');
  return segment(0xe1, [
    ...ascii('Exif\0\0'), ...ascii(little ? 'II' : 'MM'), ...n16(42), ...n32(8), ...n16(2),
    ...n16(0x010f), ...n16(2), ...n32(secret.length), ...n32(38),
    ...n16(0x0112), ...n16(3), ...n32(1), ...n16(orientation), 0, 0, ...n32(0), ...secret,
  ]);
}

type JpegOptions = { width?: number; height?: number; frame?: number; extra?: Buffer[]; scans?: number; end?: Buffer };

/** A gray JPEG: every block is just "same as before" and "nothing else". */
export function jpeg({ width = 24, height = 16, frame = 0xc0, extra = [], scans = 1, end = Buffer.from([0xff, 0xd9]) }: JpegOptions = {}) {
  const blocks = Math.ceil(width / 8) * Math.ceil(height / 8);
  const data = Buffer.alloc(Math.min(Math.ceil(blocks / 4), 100_000)); // two 0 bits per block
  if (blocks % 4) data[data.length - 1] = 0xff >> ((blocks % 4) * 2);
  const table = (id: number) => [id, 1, ...Array(15).fill(0), 0]; // one code, for the value 0
  const scan = [segment(0xda, [1, 1, 0, 0, 63, 0]), data];
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]), ...extra,
    segment(0xdb, [0, ...Array(64).fill(1)]),
    segment(frame, [8, ...u16(height), ...u16(width), 1, 1, 0x11, 0]),
    segment(0xc4, [...table(0x00), ...table(0x10)]),
    ...Array.from({ length: scans }, () => scan).flat(), end,
  ]);
}

export function chunk(type: string, body: Buffer) {
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), body]);
  const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
  length.writeUInt32BE(body.length);
  sum.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, sum]);
}

type PngOptions = {
  width?: number; height?: number; depth?: number; color?: number; interlace?: number; shade?: number;
  extra?: Buffer[]; pixels?: Buffer; end?: Buffer[];
};

/** Gray unless `color` says otherwise. `shade` makes each one a different image. */
export function png({ width = 20, height = 10, depth = 8, color = 0, interlace = 0, shade = 0, ...more }: PngOptions = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([depth, color, 0, 0, interlace], 8);
  const row = Buffer.alloc(1 + Math.ceil((width * depth * ({ 2: 3, 4: 2, 6: 4 }[color] ?? 1)) / 8), shade % 256);
  row[0] = 0;
  row[1] = shade >> 8;
  const pixels = more.pixels ?? deflateSync(Buffer.concat(Array.from({ length: Math.min(height, 5000) }, () => row)));
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), ...(more.extra ?? []), chunk('IDAT', pixels),
    ...(more.end ?? [chunk('IEND', Buffer.alloc(0))]),
  ]);
}
