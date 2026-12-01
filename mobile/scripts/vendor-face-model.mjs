// Puts Google's face detector where the app serves it from.
//
//   public/models/blaze_face_short_range.tflite   (230 KB, downloaded, SHA-256 pinned)
//   public/mediapipe/wasm/*                        (the runtime, copied from node_modules)
//
// Run by `predev` and `prebuild`; both folders are git-ignored. The model is
// downloaded ONCE here, on a developer's machine, and then served from the
// app's own origin: a phone never fetches it from Google at the moment
// somebody photographs their home (see src/faceBlur.ts).
//
// Never fatal. A missing model means face blurring is off — the app fails open
// by design — so a failed download warns and lets the build go on.

import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite";
const MODEL_SHA256 = "b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f";

const modelPath = join(root, "public", "models", "blaze_face_short_range.tflite");
const wasmDir = join(root, "public", "mediapipe", "wasm");

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// The runtime: copied, so its version is always the installed package's.
try {
  const require = createRequire(import.meta.url);
  const pkg = dirname(require.resolve("@mediapipe/tasks-vision"));
  mkdirSync(wasmDir, { recursive: true });
  cpSync(join(pkg, "wasm"), wasmDir, { recursive: true });
} catch (err) {
  console.warn(`face blur: could not copy the WASM runtime (${err.message}); it will be off`);
}

// The model: kept if it is already there and is the file it should be.
if (existsSync(modelPath) && sha256(readFileSync(modelPath)) === MODEL_SHA256) {
  process.exit(0);
}
try {
  const res = await fetch(MODEL_URL);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (sha256(bytes) !== MODEL_SHA256) throw new Error("the downloaded model is not the pinned one");
  mkdirSync(dirname(modelPath), { recursive: true });
  writeFileSync(modelPath, bytes);
  console.log("face blur: model downloaded");
} catch (err) {
  console.warn(`face blur: could not fetch the model (${err.message}); it will be off`);
}
