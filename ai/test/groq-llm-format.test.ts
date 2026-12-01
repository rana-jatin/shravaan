/**
 * `response_format` on the Groq client: sent when asked for, and absent — so a
 * typed reply's request is byte-for-byte what it was — when not.
 *
 * `fetch` is the one global this client reaches for, so the test swaps it and
 * opens no socket.
 */

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { GroqLlm, GroqRequestError } from "../src/providers/groq-llm.ts";
import { testConfig } from "./helpers.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Swaps fetch for one that records the body and answers with `res`. */
function stubFetch(res: () => Response): { bodies: Array<Record<string, unknown>> } {
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return res();
  };
  return { bodies };
}

const sse = (text: string) =>
  new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\n` +
      "data: [DONE]\n\n",
  );

async function drain(llm: GroqLlm, opts: Parameters<GroqLlm["stream"]>[1]): Promise<string> {
  let out = "";
  for await (const c of llm.stream([{ role: "user", content: "hi" }], opts)) {
    if (c.type === "text") out += c.text;
  }
  return out;
}

describe("GroqLlm response_format", () => {
  it("is absent unless asked for", async () => {
    const seen = stubFetch(() => sse("hello"));
    await drain(new GroqLlm(testConfig()), {});
    assert.ok(!("response_format" in seen.bodies[0]!));
  });

  it("is passed through untouched when asked for", async () => {
    const seen = stubFetch(() => sse("{}"));
    const schema = {
      type: "json_schema",
      json_schema: { name: "x", strict: true, schema: {} },
    } as const;
    await drain(new GroqLlm(testConfig()), { responseFormat: schema });
    assert.deepEqual(seen.bodies[0]!["response_format"], schema);
  });
});

describe("GroqRequestError", () => {
  it("carries the status, with the message the client always had", async () => {
    stubFetch(() => new Response("response_format is not supported", { status: 400 }));
    await assert.rejects(
      drain(new GroqLlm(testConfig()), {}),
      (err: unknown) =>
        err instanceof GroqRequestError &&
        err.status === 400 &&
        /^Groq LLM request failed: 400 response_format/.test(err.message),
    );
  });
});
