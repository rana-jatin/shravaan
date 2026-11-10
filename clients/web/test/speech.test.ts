/**
 * Reading a reply aloud: the PCM arrives in network chunks cut anywhere, and
 * the player must only ever be handed whole 16-bit samples.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ChatApiError } from "../src/chat.ts";
import { EvenBytes, readAloud } from "../src/speech.ts";
import { FakePlayer } from "./fakes.ts";

/** A fetch that streams `chunks` as the body. */
function streaming(chunks: number[][], headers: Record<string, string> = {}): typeof fetch {
  return async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const c of chunks) controller.enqueue(new Uint8Array(c));
          controller.close();
        },
      }),
      { status: 200, headers },
    );
}

describe("the odd-byte carry", () => {
  it("hands over whole samples only, and carries a split one to the next chunk", () => {
    const samples = new EvenBytes();
    assert.deepEqual([...new Uint8Array(samples.push(new Uint8Array([1, 2, 3]))!)], [1, 2]);
    assert.equal(samples.push(new Uint8Array([])), null, "3 is still waiting for its pair");
    assert.deepEqual([...new Uint8Array(samples.push(new Uint8Array([4, 5]))!)], [3, 4]);
    assert.deepEqual([...new Uint8Array(samples.push(new Uint8Array([6]))!)], [5, 6]);
    assert.equal(samples.push(new Uint8Array([7])), null, "half a sample is not handed over");
    assert.deepEqual([...new Uint8Array(samples.push(new Uint8Array([8, 9, 10]))!)], [7, 8, 9, 10]);
  });

  it("loses nothing over a stream cut at every odd place", () => {
    const samples = new EvenBytes();
    const bytes = Array.from({ length: 101 }, (_, i) => i);
    const out: number[] = [];
    for (let i = 0; i < bytes.length; i += 3) {
      const whole = samples.push(new Uint8Array(bytes.slice(i, i + 3)));
      if (whole) out.push(...new Uint8Array(whole));
    }
    // 101 bytes is 50 samples and one byte that never found its pair.
    assert.deepEqual(out, bytes.slice(0, 100));
  });
});

describe("reading aloud", () => {
  it("plays every whole sample, at the rate the server said, and says when sound starts", async () => {
    const player = new FakePlayer();
    let started = 0;
    await readAloud(
      {
        httpBase: "http://server",
        fetch: streaming([[1], [2, 3, 4], [5, 6]], { "x-sample-rate": "22050" }),
      },
      "Your tablet is due.",
      "sig",
      player,
      new AbortController().signal,
      () => started++,
    );

    assert.equal(player.sampleRate, 22050);
    assert.deepEqual(
      player.written.flatMap((b) => [...new Uint8Array(b)]),
      [1, 2, 3, 4, 5, 6],
    );
    assert.ok(player.written.every((b) => b.byteLength % 2 === 0));
    assert.equal(started, 1);
  });

  it("refuses with the server's own words", async () => {
    const refusing = (async () =>
      new Response(JSON.stringify({ error: "invalid_request", message: "That is not ours." }), {
        status: 400,
      })) as typeof fetch;
    await assert.rejects(
      readAloud(
        { httpBase: "http://server", fetch: refusing },
        "x",
        "forged",
        new FakePlayer(),
        new AbortController().signal,
      ),
      (err) =>
        err instanceof ChatApiError && err.status === 400 && err.message === "That is not ours.",
    );
  });

  it("is quiet, not an error, when the person stopped it before it started", async () => {
    const abort = new AbortController();
    abort.abort();
    const aborting = (async () => {
      throw new DOMException("aborted", "AbortError");
    }) as typeof fetch;
    await readAloud(
      { httpBase: "http://server", fetch: aborting },
      "x",
      "s",
      new FakePlayer(),
      abort.signal,
    );
  });
});
