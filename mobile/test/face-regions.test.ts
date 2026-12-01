/**
 * Where the face blur lands. The detector and the canvas are the browser's;
 * the geometry between them is plain numbers, and it is where a face is
 * missed or a label is smudged.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BLUR_BLOCKS,
  FACE_PAD,
  TILE_MIN_CONFIDENCE,
  TILE_OVERLAP,
  blurSize,
  keepTileFinding,
  mergeBoxes,
  paddedRegions,
  tileGrid,
  type Box,
} from "../src/faceRegions.ts";

describe("paddedRegions", () => {
  it("grows a face's box on every side, so the hairline and ears are covered", () => {
    const [r] = paddedRegions([{ x: 100, y: 100, width: 100, height: 100 }], 1000, 1000);
    assert.deepEqual(r, { x: 65, y: 65, width: 170, height: 170 });
    assert.equal(FACE_PAD, 0.35);
  });

  it("stays inside the picture", () => {
    const [r] = paddedRegions([{ x: 0, y: 950, width: 100, height: 100 }], 1000, 1000);
    assert.deepEqual(r, { x: 0, y: 915, width: 135, height: 85 });
  });

  it("returns whole pixels", () => {
    const [r] = paddedRegions([{ x: 10.4, y: 10.6, width: 33.3, height: 33.3 }], 500, 500);
    for (const v of Object.values(r!)) assert.ok(Number.isInteger(v));
  });

  it("drops a box that is nothing, or not a number", () => {
    const got = paddedRegions(
      [
        { x: 10, y: 10, width: 0, height: 50 },
        { x: Number.NaN, y: 10, width: 50, height: 50 },
        { x: 5000, y: 5000, width: 50, height: 50 },
      ],
      1000,
      1000,
    );
    assert.deepEqual(got, []);
  });

  it("keeps every face when there are several", () => {
    const got = paddedRegions(
      [
        { x: 100, y: 100, width: 80, height: 80 },
        { x: 600, y: 300, width: 90, height: 90 },
      ],
      1000,
      1000,
    );
    assert.equal(got.length, 2);
  });
});

describe("blurSize", () => {
  it("leaves about ten blocks across the shorter side, whatever the face's size", () => {
    for (const edge of [40, 170, 600]) {
      const { w, h } = blurSize({ x: 0, y: 0, width: edge, height: edge });
      assert.equal(w, BLUR_BLOCKS);
      assert.equal(h, BLUR_BLOCKS);
    }
  });

  it("keeps the region's shape, and never rounds to nothing", () => {
    assert.deepEqual(blurSize({ x: 0, y: 0, width: 200, height: 100 }), { w: 20, h: 10 });
    const tiny = blurSize({ x: 0, y: 0, width: 4, height: 4 });
    assert.ok(tiny.w >= 1 && tiny.h >= 1);
  });
});

describe("tileGrid", () => {
  const inside = (t: Box, w: number, h: number) =>
    t.x >= 0 && t.y >= 0 && t.x + t.width <= w && t.y + t.height <= h;

  it("covers every pixel of the picture with squares half its long side, inside it", () => {
    for (const [w, h] of [
      [1536, 1152],
      [1536, 768],
      [1152, 1536],
      [1536, 1536],
    ] as const) {
      const tiles = tileGrid(w, h);
      assert.ok(tiles.length > 0);
      for (const t of tiles) {
        assert.ok(inside(t, w, h), `${w}x${h}: ${JSON.stringify(t)} leaves the picture`);
        assert.equal(Math.max(t.width, t.height), 768);
      }
      const corners: [number, number][] = [
        [0, 0],
        [w - 1, h - 1],
        [w - 1, 0],
        [Math.floor(w / 2), Math.floor(h / 2)],
      ];
      for (const [px, py] of corners) {
        assert.ok(
          tiles.some((t) => px >= t.x && px < t.x + t.width && py >= t.y && py < t.y + t.height),
          `${w}x${h}: (${px}, ${py}) is in no tile`,
        );
      }
    }
  });

  it("puts any face up to the overlap wholly inside some tile, wherever it is", () => {
    const [w, h] = [1536, 1152];
    const tiles = tileGrid(w, h);
    const face = Math.floor(768 * TILE_OVERLAP);
    for (let x = 0; x + face <= w; x += 37) {
      for (let y = 0; y + face <= h; y += 41) {
        assert.ok(
          tiles.some(
            (t) => x >= t.x && y >= t.y && x + face <= t.x + t.width && y + face <= t.y + t.height,
          ),
          `a ${face}px face at (${x}, ${y}) is cut by every tile`,
        );
      }
    }
  });

  it("is a handful of tiles, not dozens: each is one more run of the model", () => {
    assert.equal(tileGrid(1536, 1152).length, 6);
    assert.equal(tileGrid(1536, 768).length, 3);
  });

  it("adds nothing for a picture already as close as a tile would be", () => {
    assert.deepEqual(tileGrid(4, 4), []);
    assert.deepEqual(tileGrid(0, 0), []);
  });
});

describe("mergeBoxes", () => {
  it("joins two boxes on one face into the box covering both", () => {
    const got = mergeBoxes([
      { x: 100, y: 100, width: 100, height: 100 },
      { x: 110, y: 95, width: 100, height: 110 },
    ]);
    assert.deepEqual(got, [{ x: 100, y: 95, width: 110, height: 110 }]);
  });

  it("keeps faces that do not overlap apart", () => {
    const got = mergeBoxes([
      { x: 0, y: 0, width: 50, height: 50 },
      { x: 300, y: 0, width: 50, height: 50 },
    ]);
    assert.equal(got.length, 2);
  });

  it("keeps faces that only graze each other apart", () => {
    const got = mergeBoxes([
      { x: 0, y: 0, width: 100, height: 100 },
      { x: 90, y: 0, width: 100, height: 100 },
    ]);
    assert.equal(got.length, 2);
  });

  it("joins a chain: a box that bridges two earlier ones takes both", () => {
    const got = mergeBoxes([
      { x: 0, y: 0, width: 100, height: 100 },
      { x: 120, y: 0, width: 100, height: 100 },
      { x: 50, y: 0, width: 120, height: 100 },
    ]);
    assert.deepEqual(got, [{ x: 0, y: 0, width: 220, height: 100 }]);
  });
});

describe("keepTileFinding", () => {
  const tile = { x: 461, y: 384, width: 768, height: 768 };

  it("drops what a tile reports at a face's size: the box that covered a carton's text", () => {
    // Measured: 526 px at 0.32 over the printed lines of a medicine label.
    assert.equal(keepTileFinding({ x: 471, y: 414, width: 526, height: 526 }, 0.32, tile), false);
    // The same box, scored like a real face, is still the whole picture's to find.
    assert.equal(keepTileFinding({ x: 471, y: 414, width: 526, height: 526 }, 0.95, tile), false);
  });

  it("keeps a small face the tile was looked at for", () => {
    assert.equal(keepTileFinding({ x: 900, y: 500, width: 96, height: 96 }, 0.46, tile), true);
    assert.equal(keepTileFinding({ x: 900, y: 500, width: 164, height: 164 }, 0.95, tile), true);
  });

  it("holds a tile to a higher bar than the whole picture's", () => {
    assert.equal(TILE_MIN_CONFIDENCE, 0.4);
    assert.equal(keepTileFinding({ x: 600, y: 82, width: 210, height: 210 }, 0.37, tile), false);
  });

  it("allows a face exactly as big as the overlap, and not a pixel more", () => {
    const edge = 768 * TILE_OVERLAP;
    assert.equal(keepTileFinding({ x: 0, y: 0, width: edge, height: edge }, 0.9, tile), true);
    assert.equal(keepTileFinding({ x: 0, y: 0, width: edge + 1, height: edge }, 0.9, tile), false);
  });
});
