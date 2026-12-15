// The picture the local pocket-city stand-in publishes: a small isometric town under a banner that says it is a
// scripted stand-in, not a kit render. Drawn here in pure Node (a palette PNG, zlib and a CRC-32), so the committed
// fixture can be made again and checked against this code. Run it to write the fixture again:
//   npx tsx tools/surface/stand-in-png.ts
// @anchor support: draws the local pocket-city stand-in's fixture picture, a labelled PNG made with no dependency
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
/** Where the stand-in's script publishes the picture from. */
export const STAND_IN_PNG = path.join(ROOT, 'examples', 'scripts', 'pocket-city', 'fixtures', 'city.png');
export const STAND_IN_SIZE = { width: 1200, height: 750 } as const;
/** The words on the banner, and in the PNG's own text chunks. */
export const STAND_IN_LABEL = 'SCRIPTED STAND-IN';
export const STAND_IN_NOTE = 'NOT A KIT RENDER';
export const STAND_IN_TEXT: Record<string, string> = {
  Title: 'Pocket City (scripted stand-in)',
  Description: 'Scripted stand-in: not a kit render. The same fixed picture for every local run of the city automation.',
};

const { width: W, height: H } = STAND_IN_SIZE;

// The palette, by index.
const PAPER = 0, GROUND = 1, WATER = 2, WALL = 3, SHADE = 4, ROOF = 5, BANNER = 6, INK = 7, ROAD = 8, TREE = 9, EDGE = 10;
const PALETTE = ['#f4efe6', '#dfe6d3', '#9cc3d5', '#efe2c8', '#c9b48f', '#b5553a', '#1f2a36', '#ffffff', '#d6cdbb', '#6f9a5b', '#a9b59a'];

/** 5×7 glyphs for the banner's letters only. */
const GLYPHS: Record<string, string[]> = {
  A: [' ### ', '#   #', '#   #', '#####', '#   #', '#   #', '#   #'],
  C: [' ####', '#    ', '#    ', '#    ', '#    ', '#    ', ' ####'],
  D: ['#### ', '#   #', '#   #', '#   #', '#   #', '#   #', '#### '],
  E: ['#####', '#    ', '#    ', '#### ', '#    ', '#    ', '#####'],
  I: ['#####', '  #  ', '  #  ', '  #  ', '  #  ', '  #  ', '#####'],
  K: ['#   #', '#  # ', '# #  ', '##   ', '# #  ', '#  # ', '#   #'],
  N: ['#   #', '##  #', '# # #', '#  ##', '#   #', '#   #', '#   #'],
  O: [' ### ', '#   #', '#   #', '#   #', '#   #', '#   #', ' ### '],
  P: ['#### ', '#   #', '#   #', '#### ', '#    ', '#    ', '#    '],
  R: ['#### ', '#   #', '#   #', '#### ', '# #  ', '#  # ', '#   #'],
  S: [' ####', '#    ', '#    ', ' ### ', '    #', '    #', '#### '],
  T: ['#####', '  #  ', '  #  ', '  #  ', '  #  ', '  #  ', '  #  '],
  '-': ['     ', '     ', '     ', '#####', '     ', '     ', '     '],
  ' ': ['     ', '     ', '     ', '     ', '     ', '     ', '     '],
};

type Point = [number, number];

class Canvas {
  readonly px = new Uint8Array(W * H).fill(PAPER);

  rect(x0: number, y0: number, x1: number, y1: number, c: number): void {
    for (let y = Math.max(0, y0); y < Math.min(H, y1); y++) this.px.fill(c, y * W + Math.max(0, x0), y * W + Math.min(W, x1));
  }

  /** A convex polygon, filled row by row between its leftmost and rightmost crossing. */
  poly(points: Point[], c: number): void {
    const ys = points.map((p) => p[1]);
    for (let y = Math.max(0, Math.floor(Math.min(...ys))); y <= Math.min(H - 1, Math.ceil(Math.max(...ys))); y++) {
      const yc = y + 0.5;
      let lo = Infinity;
      let hi = -Infinity;
      for (let k = 0; k < points.length; k++) {
        const [ax, ay] = points[k]!;
        const [bx, by] = points[(k + 1) % points.length]!;
        if ((ay <= yc && by > yc) || (by <= yc && ay > yc)) {
          const x = ax + ((yc - ay) / (by - ay)) * (bx - ax);
          lo = Math.min(lo, x);
          hi = Math.max(hi, x);
        }
      }
      if (lo <= hi) this.px.fill(c, y * W + Math.max(0, Math.round(lo)), y * W + Math.min(W, Math.round(hi)));
    }
  }

  text(s: string, x: number, y: number, scale: number, c: number): void {
    for (const [n, ch] of [...s].entries()) {
      const g = GLYPHS[ch];
      if (!g) throw new Error(`no glyph for "${ch}"`);
      g.forEach((row, gy) => {
        [...row].forEach((on, gx) => {
          if (on === '#') this.rect(x + n * 6 * scale + gx * scale, y + gy * scale, x + n * 6 * scale + (gx + 1) * scale, y + (gy + 1) * scale, c);
        });
      });
    }
  }
}

const textWidth = (s: string, scale: number): number => (s.length * 6 - 1) * scale;

/** The picture's pixels, one palette index each, row by row. */
export function standInPixels(): Uint8Array {
  const cv = new Canvas();
  // An isometric grid of N×N tiles, its top corner at (CX, TOP).
  const N = 10, TW = 64, TH = 32, CX = W / 2, TOP = 150;
  const at = (i: number, j: number): Point => [CX + ((i - j) * TW) / 2, TOP + ((i + j) * TH) / 2];
  const tile = (i: number, j: number, inset: number, lift: number): Point[] =>
    [at(i + inset, j + inset), at(i + 1 - inset, j + inset), at(i + 1 - inset, j + 1 - inset), at(i + inset, j + 1 - inset)].map(([x, y]) => [x, y - lift] as Point);

  // The ground, with its edge showing below it.
  cv.poly([at(0, 0), at(N, 0), [at(N, 0)[0], at(N, 0)[1] + 14], [at(N, N)[0], at(N, N)[1] + 14], [at(0, N)[0], at(0, N)[1] + 14], at(0, N)], EDGE);
  cv.poly([at(0, 0), at(N, 0), at(N, N), at(0, N)], GROUND);

  // A fixed scatter of heights: the same town on every run.
  let seed = 7;
  // A 31-bit LCG in exact integer arithmetic (Math.imul), so no product loses bits to floating point.
  const rand = (): number => (seed = ((Math.imul(seed, 1103515245) + 12345) >>> 0) & 0x7fffffff) / 2147483648;
  for (let d = 0; d <= 2 * (N - 1); d++) {
    for (let i = 0; i < N; i++) {
      const j = d - i;
      if (j < 0 || j >= N) continue;
      const r = rand();
      if (j === 6) {
        cv.poly(tile(i, j, 0, 0), WATER);
        continue;
      }
      if (i === 4) {
        cv.poly(tile(i, j, 0, 0), ROAD);
        continue;
      }
      if (r < 0.24) {
        // a tree: a small green diamond on a short trunk
        const [x, y] = at(i + 0.5, j + 0.5);
        cv.rect(Math.round(x) - 2, Math.round(y) - 14, Math.round(x) + 2, Math.round(y), SHADE);
        cv.poly([[x, y - 36], [x + 12, y - 22], [x, y - 10], [x - 12, y - 22]], TREE);
        continue;
      }
      const h = 12 + Math.floor(r * 44) + (i === 6 && j === 3 ? 70 : 0);
      // the footprint's corners: top, right, bottom, left
      const [, rr, b, l] = tile(i, j, 0.14, 0) as [Point, Point, Point, Point];
      // the sunlit wall (left), the shaded wall (right), then the roof
      cv.poly([l, b, [b[0], b[1] - h], [l[0], l[1] - h]], WALL);
      cv.poly([b, rr, [rr[0], rr[1] - h], [b[0], b[1] - h]], SHADE);
      cv.poly(tile(i, j, 0.14, h), ROOF);
    }
  }

  // The banner: what this picture is, in words a person reads first.
  cv.rect(150, 585, 1050, 725, BANNER);
  cv.text(STAND_IN_LABEL, Math.round((W - textWidth(STAND_IN_LABEL, 7)) / 2), 603, 7, INK);
  cv.text(STAND_IN_NOTE, Math.round((W - textWidth(STAND_IN_NOTE, 4)) / 2), 671, 4, INK);
  return cv.px;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32 as PNG chunks carry it (ISO 3309). */
export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** The picture's scanlines as a PNG filters them: a filter byte (0, none) before each row. */
export function standInScanlines(): Buffer {
  const px = standInPixels();
  const out = Buffer.alloc(H * (W + 1));
  for (let y = 0; y < H; y++) out.set(px.subarray(y * W, (y + 1) * W), y * (W + 1) + 1);
  return out;
}

/** The whole PNG file: 8-bit palette, the text chunks, one deflated IDAT. */
export function standInPng(): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr.set([8, 3, 0, 0, 0], 8); // bit depth 8, palette, deflate, adaptive filtering, no interlace
  const plte = Buffer.from(PALETTE.flatMap((hex) => [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16))));
  const text = Object.entries(STAND_IN_TEXT).map(([k, v]) => chunk('tEXt', Buffer.from(`${k}\0${v}`, 'latin1')));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('PLTE', plte),
    ...text,
    chunk('IDAT', deflateSync(standInScanlines(), { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const png = standInPng();
  writeFileSync(STAND_IN_PNG, png);
  process.stdout.write(`wrote ${path.relative(ROOT, STAND_IN_PNG)} (${png.length} bytes)\n`);
}
