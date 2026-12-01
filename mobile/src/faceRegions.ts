/**
 * Where to blur, as plain geometry: no canvas, no model, so it runs under
 * node:test and nothing about it depends on a browser.
 *
 * A face detector reports a tight box around the face. A tight box leaves the
 * hairline, the ears and the chin outside it, and those are most of what
 * somebody who knows the person recognises them by — so each box is grown
 * before it is blurred.
 */

export type Box = { x: number; y: number; width: number; height: number };

/**
 * How far each box grows on every side, as a share of its own size.
 *
 * Generous on purpose: a blur that misses an ear is a face, and a blur that is
 * a little too big costs a few pixels of background. 35% reaches the hairline
 * and the jaw on the face detector's boxes, which sit inside the head.
 */
export const FACE_PAD = 0.35;

/** A box smaller than this, after clamping, is not a face a person could be known by. */
const MIN_EDGE_PX = 4;

/**
 * The boxes to blur: each one grown by FACE_PAD, kept inside the picture,
 * and rounded to whole pixels, since a canvas draws between them badly.
 */
export function paddedRegions(
  boxes: readonly Box[],
  width: number,
  height: number,
  pad: number = FACE_PAD,
): Box[] {
  const out: Box[] = [];
  for (const b of boxes) {
    if (![b.x, b.y, b.width, b.height].every(Number.isFinite) || b.width <= 0 || b.height <= 0) {
      continue;
    }
    const x0 = Math.max(0, Math.floor(b.x - b.width * pad));
    const y0 = Math.max(0, Math.floor(b.y - b.height * pad));
    const x1 = Math.min(width, Math.ceil(b.x + b.width * (1 + pad)));
    const y1 = Math.min(height, Math.ceil(b.y + b.height * (1 + pad)));
    if (x1 - x0 < MIN_EDGE_PX || y1 - y0 < MIN_EDGE_PX) continue;
    out.push({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
  }
  return out;
}

/**
 * Where to look a second time, closer up.
 *
 * WHY. The short-range detector shrinks whatever it is given to 128 px on the
 * long side, and a face under about 15 of those pixels is not found. Measured
 * in Chrome (2026-12-01, the same portrait shrunk into a 1536x1152 frame): a
 * face 14% of the frame's width was found and one 11% wide was not; and a
 * person standing beside the carton they held up, the photo this feature
 * exists for, went to Groq unblurred with a face 12% wide. Looking at a square
 * half the long side shows the model each face twice as large: with the
 * tiles, the same run found faces down to 96 px (6% of the long side) and
 * missed 85 px, once keepTileFinding's bar applied.
 *
 * Squares, because the detector letterboxes a non-square input, which spends
 * its 128 pixels on padding. Neighbours overlap by 40% of a tile, so any face
 * up to that size is wholly inside one of them; anything bigger is found by
 * the pass over the whole picture.
 *
 * A picture whose long side is not more than a tile's gets no tiles: the whole
 * picture is already as close as a tile would be.
 */
export const TILE_SHARE = 0.5;
export const TILE_OVERLAP = 0.4;

export function tileGrid(
  width: number,
  height: number,
  share: number = TILE_SHARE,
  overlap: number = TILE_OVERLAP,
): Box[] {
  const side = Math.round(Math.max(width, height) * share);
  if (side < MIN_EDGE_PX || side >= Math.max(width, height)) return [];
  const stride = Math.max(1, Math.round(side * (1 - overlap)));

  /** Starts along one axis: evenly stepped, the last one flush with the edge. */
  const starts = (length: number): number[] => {
    if (length <= side) return [0];
    const out: number[] = [];
    for (let s = 0; s + side < length; s += stride) out.push(s);
    out.push(length - side);
    return out;
  };

  const tiles: Box[] = [];
  for (const y of starts(height)) {
    for (const x of starts(width)) {
      tiles.push({ x, y, width: Math.min(side, width), height: Math.min(side, height) });
    }
  }
  return tiles;
}

/**
 * Which of a tile's findings to believe. Seven looks instead of one is seven
 * chances to see a face that is not there, and the first run of the tiles
 * found two (2026-12-01, Chrome): a box 526 px wide over the printed text of
 * a medicine carton, at 0.32, and one on a flag behind a portrait, at 0.37.
 * The carton one is the expensive kind: it smudges the expiry this feature
 * is mostly used to read.
 *
 * Two rules, one principled and one fitted:
 *
 * - NOTHING BIGGER THAN THE OVERLAP. Tiles are there for small faces; a face
 *   too big to sit inside the overlap is the whole picture's to find, and a
 *   tile that reports one is reporting texture. This alone drops the carton.
 * - A HIGHER BAR THAN THE WHOLE PICTURE'S 0.3. Small real faces in the same
 *   run scored 0.95, 0.96, 0.92, 0.58, 0.46 and, at 85 px, 0.31; the two
 *   mistakes 0.32 and 0.37. So 0.4 gives up the 85 px face to drop them. That
 *   is a line between FIVE NUMBERS from one portrait and two labels, not a
 *   tuned threshold, and it is the first thing to revisit with real photos.
 */
export const TILE_MIN_CONFIDENCE = 0.4;

export function keepTileFinding(box: Box, score: number, tile: Box): boolean {
  const largest = Math.max(tile.width, tile.height) * TILE_OVERLAP;
  return score >= TILE_MIN_CONFIDENCE && Math.max(box.width, box.height) <= largest;
}

/**
 * One box per face. The whole picture and the tiles find the same face more
 * than once, in slightly different places; blurring it twice would be
 * harmless, but the count is what a caller is told, so overlapping boxes are
 * joined into the box that covers both. "Overlapping" is generous — a third of
 * the smaller box — because two boxes on one face never agree exactly, and
 * joining two real faces that touch only makes one blur bigger.
 */
export function mergeBoxes(boxes: readonly Box[], minShare = 1 / 3): Box[] {
  const merged: Box[] = [];
  for (const b of boxes) {
    let current = { ...b };
    for (let i = merged.length - 1; i >= 0; i--) {
      const m = merged[i]!;
      const ix = Math.min(m.x + m.width, current.x + current.width) - Math.max(m.x, current.x);
      const iy = Math.min(m.y + m.height, current.y + current.height) - Math.max(m.y, current.y);
      if (ix <= 0 || iy <= 0) continue;
      const smaller = Math.min(m.width * m.height, current.width * current.height);
      if ((ix * iy) / smaller < minShare) continue;
      const x0 = Math.min(m.x, current.x);
      const y0 = Math.min(m.y, current.y);
      current = {
        x: x0,
        y: y0,
        width: Math.max(m.x + m.width, current.x + current.width) - x0,
        height: Math.max(m.y + m.height, current.y + current.height) - y0,
      };
      merged.splice(i, 1);
    }
    merged.push(current);
  }
  return merged;
}

/**
 * How many blocks across the shorter side of a face the blur leaves.
 *
 * Ten: the face is averaged down to a ten-pixel patch and drawn back up, which
 * keeps a skin-coloured smudge and no feature. Fewer is blurrier and no safer;
 * past about twenty, a face on a phone starts to be recognisable again.
 */
export const BLUR_BLOCKS = 10;

/** The size of the small copy a region is averaged down to before it is drawn back. */
export function blurSize(region: Box, blocks: number = BLUR_BLOCKS): { w: number; h: number } {
  const shorter = Math.min(region.width, region.height);
  const cell = Math.max(1, shorter / blocks);
  return {
    w: Math.max(1, Math.round(region.width / cell)),
    h: Math.max(1, Math.round(region.height / cell)),
  };
}
