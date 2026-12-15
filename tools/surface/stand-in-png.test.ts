import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { crc32, STAND_IN_PNG, STAND_IN_SIZE, STAND_IN_TEXT, standInPng, standInScanlines } from './stand-in-png.ts';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A PNG's chunks, each CRC checked, with its IDAT inflated: what it shows, whatever zlib packed it. */
function decode(png: Buffer) {
  expect(png.subarray(0, 8).equals(SIGNATURE)).toBe(true);
  const chunks: { type: string; data: Buffer }[] = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    const type = png.toString('latin1', at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + length);
    expect(png.readUInt32BE(at + 8 + length), `${type} CRC`).toBe(crc32(png.subarray(at + 4, at + 8 + length)));
    chunks.push({ type, data });
    at += 12 + length;
  }
  const ihdr = chunks[0]!.data;
  return {
    types: chunks.map((c) => c.type),
    width: ihdr.readUInt32BE(0),
    height: ihdr.readUInt32BE(4),
    header: [...ihdr.subarray(8)],
    palette: chunks.find((c) => c.type === 'PLTE')!.data,
    text: Object.fromEntries(chunks.filter((c) => c.type === 'tEXt').map((c) => c.data.toString('latin1').split('\0'))),
    pixels: inflateSync(Buffer.concat(chunks.filter((c) => c.type === 'IDAT').map((c) => c.data))),
  };
}

describe('the pocket-city stand-in picture', () => {
  const committed = readFileSync(STAND_IN_PNG);

  it('is the committed fixture: the same chunks and pixels the helper draws', () => {
    const shown = decode(committed);
    const drawn = decode(standInPng());
    expect({ ...shown, pixels: null }).toEqual({ ...drawn, pixels: null });
    expect(shown.pixels.equals(standInScanlines())).toBe(true);
    expect(shown.pixels.equals(drawn.pixels)).toBe(true);
  });

  it('is a 1200×750 palette PNG under 200 KB that says it is a scripted stand-in', () => {
    const png = decode(committed);
    expect([png.width, png.height]).toEqual([STAND_IN_SIZE.width, STAND_IN_SIZE.height]);
    expect([png.width, png.height]).toEqual([1200, 750]);
    expect(png.header).toEqual([8, 3, 0, 0, 0]);
    expect(png.types).toEqual(['IHDR', 'PLTE', 'tEXt', 'tEXt', 'IDAT', 'IEND']);
    expect(committed.length).toBeLessThan(200 * 1024);
    expect(png.text).toEqual(STAND_IN_TEXT);
    expect(png.text.Description).toMatch(/^Scripted stand-in: not a kit render\./);
    // every row is filter 0 and uses only the palette's colours
    const colours = png.palette.length / 3;
    for (let y = 0; y < png.height; y++) {
      const row = png.pixels.subarray(y * (png.width + 1), (y + 1) * (png.width + 1));
      expect(row[0]).toBe(0);
      expect(Math.max(...row.subarray(1))).toBeLessThan(colours);
    }
  });

  it('checks a CRC-32 as PNG defines it', () => {
    expect(crc32(Buffer.from('IEND', 'latin1'))).toBe(0xae426082);
    expect(crc32(Buffer.from('123456789', 'latin1'))).toBe(0xcbf43926);
  });
});
