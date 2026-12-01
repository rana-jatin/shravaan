/**
 * Turning what the camera gave us into something worth sending.
 *
 * WHY DOWNSCALE AT ALL, when the phone could just upload the file. A modern
 * phone photo is 3-12 MB, which is a slow upload on a home connection and a
 * body the server would refuse (MAX_BODY_BYTES in
 * backend/src/composition/chat.ts).
 *
 * NOT TOKENS, though that was the other reason given here. Measured
 * 2026-09-27 (`npm run verify:vision`): the same photo at 768, 1024 and 1536px
 * cost the same ~1,965 prompt tokens — Groq scales it to a fixed budget — so a
 * bigger edge costs upload bytes and nothing else. The same run read small
 * print on a carton held at arm's length better at 1536 than at 1024, and at
 * 1024 better when shrunk with smoothing than with the canvas default used
 * below — so both changed. The numbers are in the header of
 * backend/scripts/verify-vision.ts.
 *
 * JPEG rather than PNG on the way out, whatever came in: a photograph is not
 * line art, and PNG of a photo is several times the bytes for no visible gain.
 *
 * FACES ARE BLURRED HERE, on the downscaled canvas and before the JPEG is made
 * (faceBlur.ts): after the shrink so the detector sees the picture the server
 * will, and before the encode so nothing that was blurred is in the bytes.
 * Best effort and fail-open; see that file for what it does not catch.
 */

import { blurFaces } from "./faceBlur";

/**
 * Long edge, in pixels, after downscaling.
 *
 * 1536, up from 1024. On a medicine carton photographed at arm's length, 1024
 * read the expiry date wrong in 3 of 5 replies ("09/2027" for 08/2027); 1536
 * read it right in 5 of 5, and got no printed value wrong at all. The model is
 * charged the same tokens either way, so what this costs is upload bytes —
 * roughly twice as many, and still well under the server's caps.
 */
const MAX_EDGE = 1536;

/** JPEG quality. 0.8 is the usual knee — past it, bytes climb and eyes don't notice. */
const QUALITY = 0.8;

export class ImageInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImageInputError";
  }
}

/**
 * Read a picked file, shrink it, and hand back a `data:image/jpeg;base64,…` URL
 * ready to post.
 *
 * `createImageBitmap` rather than an `<img>` and a load event: it decodes off
 * the main thread, and on a mid-range phone a 12 MP decode is long enough to
 * drop frames if it happens on it. It also applies EXIF orientation, so a photo
 * taken in portrait does not arrive on its side.
 */
export async function fileToDataUrl(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) {
    throw new ImageInputError("That file is not a picture.");
  }

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new ImageInputError("That picture could not be opened.");
  }

  try {
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new ImageInputError("This browser cannot resize pictures.");
    // The default is "low": each output pixel samples one point of the
    // original, so a steep shrink drops the thin strokes of small print. At
    // 1024px, smoothing alone took wrong values from 4 replies in 5 to 1.
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, width, height);

    // Never throws and never blocks the photo: null means "could not look".
    await blurFaces(canvas);

    // toDataURL rather than toBlob + FileReader: the data URL is what the
    // request body needs anyway, so a Blob would only be converted back.
    const dataUrl = canvas.toDataURL("image/jpeg", QUALITY);
    if (!dataUrl.startsWith("data:image/jpeg;base64,")) {
      throw new ImageInputError("That picture could not be prepared.");
    }
    return dataUrl;
  } finally {
    // Frees the decoded pixels now rather than at the next GC — several MB per
    // photo, on a device that has little to spare.
    bitmap.close();
  }
}
