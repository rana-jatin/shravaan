/**
 * Hiding the faces in a photo before it leaves the phone.
 *
 * WHY. A photo sent to the chat goes to Groq, which is outside India (docs/05
 * Q14), and a photo taken inside somebody's home has faces in it that are not
 * the sender's — family, visitors, a selfie for an outfit question. Nothing the
 * companion does with a photo needs a face, so the face is removed at the only
 * place it can be removed for certain: here, before upload, where the pixels
 * are still ours.
 *
 * ON THE DEVICE, with no token cost and no cloud call: Google's MediaPipe Face
 * Detector (BlazeFace, the same lineage as ML Kit's), run in WASM on the CPU.
 * ML Kit itself is an Android and iOS SDK and cannot run in this app, which is
 * a web page; MediaPipe is Google's browser build of the same idea. The model
 * file and the WASM are served from this app's own origin
 * (scripts/vendor-face-model.mjs puts them in public/), never fetched from a
 * CDN — fetching a model from somebody else's server at the moment a person
 * photographs their home is not a thing to do for a privacy feature.
 *
 * FAILS OPEN, AND SAYS SO TO THE CONSOLE ONLY. If the model cannot load (not
 * vendored, offline on first use, an old browser without WASM), the photo is
 * sent as it is and the person is not told: refusing to send a picture of their
 * tablets because a face model did not download would make the camera button
 * unreliable for exactly the person it is for. The cost is that "faces are
 * hidden" is a best effort, and nothing on screen may claim more than that.
 *
 * WHAT IT DOES NOT CATCH. On the whole picture the short-range model missed a
 * face 11% of the frame wide (measured; faceRegions.ts has the numbers), so it
 * looks a second time in overlapping tiles, which found one down to 96 px, about
 * 6% of the long side, and missed 85 px. Smaller than that, a face across a
 * room or in a crowd, is still missed. It also blurs only a face, so a name tag, an ID
 * card held in a hand or a photograph on a wall is out of its reach; the
 * server's PII check (backend/src/composition/chat-photo-pii.ts) is for those.
 */

import type { FaceDetector } from "@mediapipe/tasks-vision";
import {
  blurSize,
  keepTileFinding,
  mergeBoxes,
  paddedRegions,
  tileGrid,
  type Box,
} from "./faceRegions";

const BASE = import.meta.env.BASE_URL;
const MODEL_URL = `${BASE}models/blaze_face_short_range.tflite`;
const WASM_URL = `${BASE}mediapipe/wasm`;

/**
 * Low on purpose. A missed face is the failure this exists to prevent; a
 * mistaken one is a smudge on a label that the person is asked to retake. At
 * the model's 0.5 default, a face turned away from the camera was dropped.
 */
const MIN_CONFIDENCE = 0.3;

/** Past this the model is treated as unavailable: the camera must not wait on it. */
const LOAD_TIMEOUT_MS = 10_000;

let loading: Promise<FaceDetector | null> | null = null;

/**
 * The detector, loaded once. A failure is NOT remembered: the next photo tries
 * again, because the usual cause is the first photo being taken offline.
 */
function detector(): Promise<FaceDetector | null> {
  if (loading !== null) return loading;
  const attempt = (async (): Promise<FaceDetector | null> => {
    try {
      const { FaceDetector, FilesetResolver } = await import("@mediapipe/tasks-vision");
      const files = await FilesetResolver.forVisionTasks(WASM_URL);
      return await FaceDetector.createFromOptions(files, {
        // CPU: the GPU delegate needs WebGL2 and fails on enough older phones
        // that a photo with a face in it would go out unblurred. One 1536px
        // frame is tens of milliseconds on the CPU.
        baseOptions: { modelAssetPath: MODEL_URL, delegate: "CPU" },
        runningMode: "IMAGE",
        minDetectionConfidence: MIN_CONFIDENCE,
      });
    } catch (err) {
      console.warn("face blur unavailable; the photo is sent as taken", err);
      return null;
    }
  })();
  const timed = Promise.race([
    attempt,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), LOAD_TIMEOUT_MS)),
  ]);
  loading = timed.then((d) => {
    if (d === null) loading = null;
    return d;
  });
  return loading;
}

/**
 * Blur every face found in this canvas, in place. Returns how many were
 * blurred, or `null` when the detector was unavailable and nothing was done —
 * a caller can tell "no faces" (0) from "could not look" (null).
 */
export async function blurFaces(canvas: HTMLCanvasElement): Promise<number | null> {
  const model = await detector();
  if (model === null) return null;

  // Every pass looks at the untouched picture: all the boxes are found first,
  // and only then is anything blurred.
  const boxes: Box[] = [];
  try {
    boxes.push(...found(model, canvas, 0, 0));
    // The whole picture again, a tile at a time, for the faces too small to be
    // found in it at once (faceRegions.ts, tileGrid).
    const tile = document.createElement("canvas");
    const tctx = tile.getContext("2d");
    for (const t of tctx ? tileGrid(canvas.width, canvas.height) : []) {
      tile.width = t.width;
      tile.height = t.height;
      tctx!.drawImage(canvas, t.x, t.y, t.width, t.height, 0, 0, t.width, t.height);
      for (const f of found(model, tile, t.x, t.y)) {
        if (keepTileFinding(f, f.score, t)) boxes.push(f);
      }
    }
  } catch (err) {
    // A partial look is not reported as a look: the caller must be able to
    // trust that 0 means "no faces", so any failure is "could not look".
    console.warn("face detection failed; the photo is sent as taken", err);
    return null;
  }

  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const regions = paddedRegions(mergeBoxes(boxes), canvas.width, canvas.height);
  for (const region of regions) blurRegion(ctx, canvas, region);
  return regions.length;
}

/** The faces the model finds in one canvas, moved to where that canvas sits in the photo. */
function found(
  model: FaceDetector,
  source: HTMLCanvasElement,
  dx: number,
  dy: number,
): (Box & { score: number })[] {
  return model.detect(source).detections.flatMap((d) =>
    d.boundingBox === undefined
      ? []
      : [
          {
            x: d.boundingBox.originX + dx,
            y: d.boundingBox.originY + dy,
            width: d.boundingBox.width,
            height: d.boundingBox.height,
            // No score is read as the lowest the detector reports, not as
            // certainty: it then passes the whole picture's bar and no other.
            score: d.categories[0]?.score ?? MIN_CONFIDENCE,
          },
        ],
  );
}

/**
 * Average a region down to a handful of blocks and draw it back, smoothed.
 * Done with a small canvas rather than `ctx.filter = "blur()"`, which Safari on
 * iOS does not implement: the people this app is for are not on Chrome.
 */
function blurRegion(ctx: CanvasRenderingContext2D, source: HTMLCanvasElement, r: Box): void {
  const { w, h } = blurSize(r);
  const small = document.createElement("canvas");
  small.width = w;
  small.height = h;
  const sctx = small.getContext("2d");
  if (!sctx) return;
  sctx.imageSmoothingEnabled = true;
  sctx.imageSmoothingQuality = "high";
  sctx.drawImage(source, r.x, r.y, r.width, r.height, 0, 0, w, h);

  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(small, 0, 0, w, h, r.x, r.y, r.width, r.height);
  ctx.restore();
}
