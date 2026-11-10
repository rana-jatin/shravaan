/**
 * The pure halves of capture and playback: the server decodes what it is told
 * to expect, so the framing and the sample format have to be exactly right
 * before Web Audio is ever involved.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ASR_SAMPLE_RATE,
  DEVICE_FRAME_MS,
  floatTo16BitPcm,
  FrameCutter,
  pcm16ToFloat32,
} from "../src/audio.ts";

describe("re-cutting the microphone into frames", () => {
  it("makes frames of exactly DEVICE_FRAME_MS whatever sizes arrive", () => {
    const perFrame = (ASR_SAMPLE_RATE * DEVICE_FRAME_MS) / 1000;
    assert.equal(perFrame, 1280);
    const cutter = new FrameCutter(perFrame);

    // A browser's 2048-sample buffers: one frame, then a remainder of 768.
    assert.equal(cutter.push(new Int16Array(2048)).length, 1);
    // 768 + 2048 = 2816: two frames, 256 left over.
    const frames = cutter.push(new Int16Array(2048));
    assert.equal(frames.length, 2);
    assert.ok(frames.every((f) => f.byteLength === perFrame * 2));
  });

  it("keeps the samples in order across the cut", () => {
    const cutter = new FrameCutter(4);
    assert.deepEqual(cutter.push(new Int16Array([1, 2, 3])), []);
    const [frame] = cutter.push(new Int16Array([4, 5, 6]));
    assert.deepEqual([...new Int16Array(frame!)], [1, 2, 3, 4]);
    const [next] = cutter.push(new Int16Array([7, 8]));
    assert.deepEqual([...new Int16Array(next!)], [5, 6, 7, 8]);
  });

  it("forgets the remainder when reset, so a new call does not start mid-word", () => {
    const cutter = new FrameCutter(4);
    cutter.push(new Int16Array([1, 2, 3]));
    cutter.reset();
    const [frame] = cutter.push(new Int16Array([9, 9, 9, 9]));
    assert.deepEqual([...new Int16Array(frame!)], [9, 9, 9, 9]);
  });
});

describe("the sample format", () => {
  it("writes little-endian linear16, clipping anything outside [-1, 1]", () => {
    const view = new DataView(floatTo16BitPcm(new Float32Array([0, 1, -1, 2, -2, 0.5])));
    const read = (i: number) => view.getInt16(i * 2, true);
    assert.deepEqual([0, 1, 2, 3, 4, 5].map(read), [0, 32767, -32768, 32767, -32768, 16383]);
  });

  it("reads linear16 back into floats in [-1, 1)", () => {
    const floats = pcm16ToFloat32(new Int16Array([0, 16384, -32768, 32767]).buffer);
    assert.deepEqual([...floats], [0, 0.5, -1, 32767 / 32768]);
  });
});
