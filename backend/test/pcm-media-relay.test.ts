/**
 * Radio for a device with no decoder, against a fake ffmpeg.
 *
 * What matters: the stream is paced (never a burst), a stop silences the
 * device at once, a dead station falls through to the next URL, and a stream
 * that cannot play at all tells the session it is over, because a session that
 * is never told goes deaf.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import type { ChildProcess } from "node:child_process";
import type { ServerToDevice } from "@sp-i/protocol/device.ts";
import {
  applyGain,
  createPcmMediaRelay,
  type SpawnFfmpeg,
} from "../src/transport/pcm-media-relay.ts";

class FakeProc extends EventEmitter {
  stdout = new PassThrough();
  killed = false;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

function rig() {
  const procs: { url: string; proc: FakeProc }[] = [];
  const audio: Buffer[] = [];
  const control: ServerToDevice[] = [];
  let ended = 0;
  let clock = 0;
  const spawnFfmpeg: SpawnFfmpeg = (_path, args) => {
    const proc = new FakeProc();
    procs.push({ url: args[args.indexOf("-i") + 1] ?? "", proc });
    return proc as unknown as ChildProcess;
  };
  const relay = createPcmMediaRelay({
    log: () => {},
    ffmpegPath: "ffmpeg",
    sendAudio: (pcm) => audio.push(pcm),
    sendControl: (msg) => control.push(msg),
    onEnded: () => ended++,
    spawnFfmpeg,
    now: () => clock,
  });
  return {
    relay,
    procs,
    audio,
    control,
    ended: () => ended,
    advance: (ms: number) => (clock += ms),
  };
}

const play = (urls: string[], volume = 100): ServerToDevice => ({
  type: "play_media",
  volume,
  source: "radio",
  title: "Test",
  language: "hi-IN",
  urls,
});

const tick = () => new Promise((r) => setImmediate(r));

describe("pcm media relay", () => {
  it("sends the stream in 100 ms frames and never more than 0.4 s ahead of the clock", async () => {
    const t = rig();
    t.relay.handle(play(["https://a.example/s"]));
    // Five seconds of audio arrive at once, as a fast decoder would deliver it.
    t.procs[0]!.proc.stdout.write(Buffer.alloc(240_000));
    await tick();
    const bytes = t.audio.reduce((n, b) => n + b.length, 0);
    assert.ok(t.audio.every((b) => b.length === 4800));
    assert.ok(bytes <= 19_200 + 4800, `sent ${bytes} bytes against a clock that has not moved`);
    assert.ok(bytes >= 19_200, "should fill the device's lead");
    t.relay.close();
  });

  it("stop kills ffmpeg and clears what the device has queued", () => {
    const t = rig();
    t.relay.handle(play(["https://a.example/s"]));
    t.relay.handle({ type: "stop_media" });
    assert.equal(t.procs[0]!.proc.killed, true);
    assert.deepEqual(t.control, [{ type: "clear_audio" }]);
    assert.equal(t.ended(), 0, "a stop is not the stream ending on its own");
  });

  it("tries the next URL when a station dies before it plays", () => {
    const t = rig();
    t.relay.handle(play(["https://a.example/s", "https://b.example/s"]));
    t.procs[0]!.proc.emit("close");
    assert.equal(t.procs.length, 2);
    assert.equal(t.procs[1]!.url, "https://b.example/s");
    assert.equal(t.ended(), 0);
    t.relay.close();
  });

  it("tells the session and the device when every station fails", () => {
    const t = rig();
    t.relay.handle(play(["https://a.example/s"]));
    t.procs[0]!.proc.emit("error", Object.assign(new Error("spawn ffmpeg ENOENT"), {}));
    t.procs[0]!.proc.emit("close");
    assert.equal(t.ended(), 1);
    assert.deepEqual(t.control, [{ type: "stop_media" }]);
  });

  it("a YouTube track ends at once: the server cannot resolve it", () => {
    const t = rig();
    t.relay.handle({
      type: "play_media",
      volume: 70,
      source: "youtube",
      title: "Song",
      artist: null,
      video_id: "abc",
    });
    assert.equal(t.procs.length, 0);
    assert.equal(t.ended(), 1);
  });

  it("scales by the volume and clamps instead of wrapping", () => {
    const loud = Buffer.alloc(4);
    loud.writeInt16LE(30000, 0);
    loud.writeInt16LE(-30000, 2);
    const half = applyGain(loud, 0.5);
    assert.equal(half.readInt16LE(0), 15000);
    assert.equal(half.readInt16LE(2), -15000);
    const over = applyGain(loud, 2);
    assert.equal(over.readInt16LE(0), 32767);
    assert.equal(over.readInt16LE(2), -32768);
    assert.equal(loud.readInt16LE(0), 30000, "the input is not modified");
  });
});
