// What an uploaded photo keeps (src/images/sanitize.ts). The images are made by code: test/fixtures/images.ts.
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { MAX_SIDE, sanitizeImage } from '../src/images/sanitize.js';
import { chunk, exif, jpeg, png, segment } from './fixtures/images.js';

const codeOf = async (file: Buffer) => {
  try {
    await sanitizeImage(file);
    return 'accepted';
  } catch (err) {
    return (err as { code?: string }).code;
  }
};
const text = (value: string) => Buffer.from(value, 'latin1');

describe('a JPEG', () => {
  it('loses the location, the camera, the comments, the profile and what follows its end', async () => {
    const extra = [segment(0xe0, [...text('JFIF\0')]), exif(1), segment(0xe2, [...text('ICC secret')]), segment(0xfe, [...text('comment')])];
    const { data, ...size } = await sanitizeImage(jpeg({ extra, end: Buffer.concat([Buffer.from([0xff, 0xd9]), text('<script>'), jpeg()]) }));
    expect(size).toEqual({ mimeType: 'image/jpeg', width: 24, height: 16 });
    expect(data).toEqual(jpeg());
  });

  it('keeps only its orientation, and measures what is seen', async () => {
    for (const little of [false, true]) {
      for (const orientation of [2, 3, 6, 8]) {
        const { data, width, height } = await sanitizeImage(jpeg({ extra: [exif(orientation, little)] }));
        expect([width, height]).toEqual(orientation >= 5 ? [16, 24] : [24, 16]);
        expect(data.includes('GPS') || data.includes('Camara')).toBe(false);
        // What is left says the same when it is read again, and it is the orientation alone.
        expect(data.length - jpeg().length).toBe(36);
        expect(data.readUInt16BE(30)).toBe(orientation);
        expect((await sanitizeImage(data)).data).toEqual(data);
      }
    }
    for (const orientation of [0, 9]) expect((await sanitizeImage(jpeg({ extra: [exif(orientation)] }))).data).toEqual(jpeg());
    expect((await sanitizeImage(jpeg({ extra: [segment(0xe1, [...text('Exif\0\0MM')])] }))).data).toEqual(jpeg());
  });

  it('keeps how its colors are written, without the rest of that segment', async () => {
    const adobe = segment(0xee, [...text('Adobe'), 0, 100, 1, 2, 3, 4, 0, ...text('secret')]);
    const color = Buffer.concat([jpeg()]);
    const at = color.indexOf(Buffer.from([0xff, 0xc0]));
    const frame = segment(0xc0, [8, 0, 16, 0, 24, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0]);
    const file = Buffer.concat([color.subarray(0, 2), adobe, color.subarray(2, at), frame, color.subarray(at + 13)]);
    const { data } = await sanitizeImage(file);
    expect(data.subarray(2, 18)).toEqual(segment(0xee, [...text('Adobe'), 0, 100, 0, 0, 0, 0, 0]));
    expect(data.includes('secret')).toBe(false);
  });

  it('is refused when it is cut, damaged or made to exhaust a phone', async () => {
    const whole = jpeg();
    for (let length = 3; length < whole.length; length += 1) expect(await codeOf(whole.subarray(0, length))).toBe('IMAGE_INVALID');
    expect(await codeOf(jpeg({ frame: 0xc3 }))).toBe('IMAGE_INVALID'); // lossless: phones do not draw it
    expect(await codeOf(jpeg({ extra: [segment(0xdb, [0, 1, 2])] }))).toBe('IMAGE_INVALID');
    expect(await codeOf(jpeg({ extra: [segment(0xc4, [0, ...Array(16).fill(255)])] }))).toBe('IMAGE_INVALID');
    expect(await codeOf(jpeg({ width: 0 }))).toBe('IMAGE_INVALID');
    expect(await codeOf(jpeg({ width: MAX_SIDE }))).toBe('accepted');
    expect(await codeOf(jpeg({ width: MAX_SIDE + 1 }))).toBe('IMAGE_DIMENSIONS');
    expect(await codeOf(jpeg({ height: 65_535 }))).toBe('IMAGE_DIMENSIONS');
    expect(await codeOf(jpeg({ frame: 0xc2, scans: 10 }))).toBe('accepted');
    expect(await codeOf(jpeg({ frame: 0xc2, scans: 101 }))).toBe('IMAGE_INVALID');
  });
});

describe('a PNG', () => {
  it('loses its texts, dates, Exif and animation, and what follows its end', async () => {
    const extra = [chunk('eXIf', exif(6)), chunk('tEXt', text('GPS\0here')), chunk('acTL', Buffer.alloc(8)), chunk('iCCP', text('x'))];
    const end = [chunk('fdAT', text('frame')), chunk('IEND', Buffer.alloc(0)), text('PK zip')];
    const { data, ...size } = await sanitizeImage(png({ extra, end }));
    expect(size).toEqual({ mimeType: 'image/png', width: 20, height: 10 });
    expect(data).toEqual(png());
    const hidden = Buffer.concat([deflateSync(Buffer.alloc(210)), text('hidden')]);
    expect((await sanitizeImage(png({ pixels: hidden }))).data).toEqual(png());
  });

  it('is accepted in every depth, with transparency, a palette or interlaced', async () => {
    for (const [color, depth] of [[0, 1], [0, 16], [2, 8], [4, 8], [6, 16]]) expect(await codeOf(png({ color, depth, width: 13 }))).toBe('accepted');
    const palette = chunk('PLTE', Buffer.alloc(6));
    const transparency = chunk('tRNS', Buffer.alloc(2));
    const file = png({ color: 3, depth: 2, extra: [palette, transparency] });
    expect((await sanitizeImage(file)).data).toEqual(file);
    // 5 × 5 at one byte per pixel: passes of 1×1, 1×1, 2×1, 1×2, 3×1, 2×2... each row with its filter byte.
    const interlaced = deflateSync(Buffer.alloc(2 + 2 + 3 + 2 * 2 + 4 + 3 * 3 + 2 * 6));
    expect(await codeOf(png({ width: 5, height: 5, interlace: 1, pixels: interlaced }))).toBe('accepted');
    expect(await codeOf(png({ width: 5, height: 5, interlace: 1 }))).toBe('IMAGE_INVALID');
  });

  it('is refused when it is cut, damaged or unfolds into more than it says', async () => {
    const whole = png();
    for (let length = 8; length < whole.length; length += 1) expect(await codeOf(whole.subarray(0, length))).toBe('IMAGE_INVALID');
    for (let at = 8; at < whole.length; at += 1) {
      const damaged = Buffer.from(whole);
      damaged[at] ^= 1;
      expect(await codeOf(damaged)).toBe('IMAGE_INVALID');
    }
    const bomb = deflateSync(Buffer.alloc(30_000_000));
    expect(bomb.length).toBeLessThan(100_000);
    expect(await codeOf(png({ pixels: bomb }))).toBe('IMAGE_INVALID');
    expect(await codeOf(png({ pixels: deflateSync(Buffer.alloc(209)) }))).toBe('IMAGE_INVALID');
    expect(await codeOf(png({ width: 60_000, height: 60_000 }))).toBe('IMAGE_DIMENSIONS');
    expect(await codeOf(png({ color: 3 }))).toBe('IMAGE_INVALID'); // without its palette
    expect(await codeOf(png({ depth: 3 }))).toBe('IMAGE_INVALID');
    expect(await codeOf(png({ extra: [chunk('ABCD', Buffer.alloc(1))] }))).toBe('IMAGE_INVALID');
  });
});

it('any other file is refused, whatever it says it is', async () => {
  const others = ['', 'GIF89a', '<svg xmlns="http://www.w3.org/2000/svg"/>', 'RIFF\0\0\0\0WEBPVP8 ', '%PDF-1.7', '\0\0\0\x18ftypheic'];
  for (const file of others) expect(await codeOf(text(file))).toBe('IMAGE_TYPE');
  await expect(sanitizeImage({})).rejects.toMatchObject({ code: 'IMAGE_TYPE' });
});
