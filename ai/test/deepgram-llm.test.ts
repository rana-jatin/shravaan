/**
 * DeepgramLlm against a canned SSE body: what it sends, what it refuses to send,
 * and how it maps a failure into the vocabulary the turn loop retries on.
 * No network. The live behaviour is `npm run verify:llm`.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "@sp-i/shared/config/env.ts";
import { DeepgramLlm } from "../src/providers/deepgram-llm.ts";
import {
  EmptyCompletionError,
  RateLimitError,
  type StreamChunk,
  type ToolSchema,
} from "../src/providers/llm-client.ts";
import { testConfig } from "./helpers.ts";

const TOOL: ToolSchema = {
  type: "function",
  function: {
    name: "get_time",
    description: "the time",
    parameters: { type: "object", properties: {} },
    strict: true,
  },
};

function sse(...frames: Array<object | "[DONE]">): string {
  return frames.map((f) => `data: ${f === "[DONE]" ? f : JSON.stringify(f)}\n\n`).join("");
}
const text = (content: string) => ({ choices: [{ index: 0, delta: { content } }] });
const finish = (reason: string) => ({
  choices: [{ index: 0, delta: {}, finish_reason: reason }],
});
const usage = { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } };

type Seen = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

function fakeFetch(reply: { status?: number; body?: string }, seen: Seen[] = []): typeof fetch {
  return async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({
      url: String(url),
      headers: init?.headers as Record<string, string>,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return new Response(reply.body ?? "", { status: reply.status ?? 200 });
  };
}

function cfg() {
  return testConfig({ deepgram: { apiKey: "dg-test-key" } });
}

async function collect(it: AsyncGenerator<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = [];
  for await (const c of it) out.push(c);
  return out;
}

describe("deepgram llm — the request", () => {
  it("posts to /v1/think with the Token scheme and the one streaming option it accepts", async () => {
    const seen: Seen[] = [];
    const llm = new DeepgramLlm(
      cfg(),
      fakeFetch({ body: sse(text("hi"), finish("stop"), usage, "[DONE]") }, seen),
    );
    await collect(llm.stream([{ role: "user", content: "hello" }]));

    assert.equal(seen[0]!.url, "https://agent.deepgram.com/v1/think");
    assert.equal(seen[0]!.headers["Authorization"], "Token dg-test-key");
    assert.equal(seen[0]!.body["model"], "think-fast");
    assert.equal(seen[0]!.body["stream"], true);
    assert.deepEqual(seen[0]!.body["stream_options"], { include_usage: true });
  });

  it("never sends a field the endpoint rejects", async () => {
    const seen: Seen[] = [];
    const llm = new DeepgramLlm(
      cfg(),
      fakeFetch({ body: sse(text("hi"), finish("stop"), "[DONE]") }, seen),
    );
    await collect(
      llm.stream([{ role: "user", content: "x" }], {
        tools: [TOOL],
        toolChoice: "auto",
        maxTokens: 700,
        temperature: 0.2,
      }),
    );
    const body = seen[0]!.body;
    assert.equal("tool_choice" in body, false, "tool_choice is a 400 on this endpoint");
    assert.equal("max_tokens" in body, false, "max_tokens is a 400 on this endpoint");
    assert.equal(body["temperature"], 0.2);
    const tool = (body["tools"] as Array<{ function: Record<string, unknown> }>)[0]!;
    assert.deepEqual(Object.keys(tool.function).sort(), ["description", "name", "parameters"]);
  });

  it("honours tool_choice none by leaving the tools out of that request", async () => {
    const seen: Seen[] = [];
    const llm = new DeepgramLlm(
      cfg(),
      fakeFetch({ body: sse(text("It is four."), finish("stop"), "[DONE]") }, seen),
    );
    await collect(
      llm.stream([{ role: "user", content: "x" }], { tools: [TOOL], toolChoice: "none" }),
    );
    assert.equal("tools" in seen[0]!.body, false);
  });

  it("warns, and does not throw, for a tool_choice it cannot honour", async () => {
    const warns: string[] = [];
    const llm = new DeepgramLlm(
      cfg(),
      fakeFetch({ body: sse(text("ok"), finish("stop"), "[DONE]") }),
    );
    await collect(
      llm.stream([{ role: "user", content: "x" }], {
        tools: [TOOL],
        toolChoice: "required",
        onWarn: (m) => void warns.push(m),
      }),
    );
    assert.equal(warns.length, 1);
  });

  it("sends mip_opt_out only when the deployment asked for it", async () => {
    const seen: Seen[] = [];
    const on = testConfig({
      deepgram: { apiKey: "dg", llmModel: "phonellm-mini-alpha-2-fp8", llmMipOptOut: true },
    });
    await collect(
      new DeepgramLlm(
        on,
        fakeFetch({ body: sse(text("a"), finish("stop"), "[DONE]") }, seen),
      ).stream([{ role: "user", content: "x" }]),
    );
    assert.equal(seen[0]!.body["mip_opt_out"], true);

    const off: Seen[] = [];
    await collect(
      new DeepgramLlm(
        cfg(),
        fakeFetch({ body: sse(text("a"), finish("stop"), "[DONE]") }, off),
      ).stream([{ role: "user", content: "x" }]),
    );
    assert.equal("mip_opt_out" in off[0]!.body, false);
  });
});

describe("deepgram llm — the stream", () => {
  it("yields text deltas in order", async () => {
    const llm = new DeepgramLlm(
      cfg(),
      fakeFetch({ body: sse(text("Hel"), text("lo"), finish("stop"), usage, "[DONE]") }),
    );
    const out = await collect(llm.stream([{ role: "user", content: "x" }]));
    assert.deepEqual(out, [
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
    ]);
  });

  it("reads a tool call that arrives whole, after text the model spoke first", async () => {
    const call = {
      choices: [
        {
          index: 0,
          delta: {
            content: "",
            tool_calls: [
              {
                index: 0,
                id: "call-1",
                type: "function",
                function: { name: "get_time", arguments: '{"timezone":"Asia/Kolkata"}' },
              },
            ],
          },
        },
      ],
    };
    const llm = new DeepgramLlm(
      cfg(),
      fakeFetch({ body: sse(text("Checking."), call, finish("tool_calls"), usage, "[DONE]") }),
    );
    const out = await collect(llm.stream([{ role: "user", content: "x" }], { tools: [TOOL] }));
    assert.deepEqual(out, [
      { type: "text", text: "Checking." },
      { type: "tool_call", id: "call-1", name: "get_time", args: { timezone: "Asia/Kolkata" } },
    ]);
  });

  it("reassembles arguments that are fragmented, as Sarvam's are", async () => {
    const frag = (args: string, extra: object = {}) => ({
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { arguments: args }, ...extra }] },
        },
      ],
    });
    const llm = new DeepgramLlm(
      cfg(),
      fakeFetch({
        body: sse(
          frag("", { id: "c1", function: { name: "recall", arguments: "" } }),
          frag('{"que'),
          frag('ry":"sister"}'),
          finish("tool_calls"),
          "[DONE]",
        ),
      }),
    );
    const out = await collect(llm.stream([{ role: "user", content: "x" }], { tools: [TOOL] }));
    assert.equal(out.length, 1);
    assert.equal(out[0]!.type === "tool_call" && out[0]!.name, "recall");
  });

  it("does not act on a tool call from a stream that broke off", async () => {
    const warns: string[] = [];
    const broken = {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: "c", function: { name: "remember_this", arguments: '{"te' } },
            ],
          },
        },
      ],
    };
    const llm = new DeepgramLlm(cfg(), fakeFetch({ body: sse(text("Noting"), broken) }));
    const out = await collect(
      llm.stream([{ role: "user", content: "x" }], { onWarn: (m) => void warns.push(m) }),
    );
    assert.deepEqual(out, [{ type: "text", text: "Noting" }], "half a payload is never run");
    assert.ok(warns.some((w) => /cut off/.test(w)));
  });

  it("raises EmptyCompletionError for a stream that said nothing", async () => {
    const llm = new DeepgramLlm(cfg(), fakeFetch({ body: sse(finish("stop"), usage, "[DONE]") }));
    await assert.rejects(
      collect(llm.stream([{ role: "user", content: "x" }])),
      EmptyCompletionError,
    );
  });
});

describe("deepgram llm — failures", () => {
  it("maps a 429 to the error the turn loop retries on", async () => {
    const llm = new DeepgramLlm(cfg(), fakeFetch({ status: 429, body: "{}" }));
    await assert.rejects(collect(llm.stream([{ role: "user", content: "x" }])), RateLimitError);
  });

  it("says Early Access when the project is not enrolled", async () => {
    const llm = new DeepgramLlm(
      cfg(),
      fakeFetch({ status: 403, body: '{"err_code":"INSUFFICIENT_PERMISSIONS"}' }),
    );
    await assert.rejects(
      collect(llm.stream([{ role: "user", content: "x" }])),
      /403.*Early Access/s,
    );
  });

  it("refuses to run without a key", async () => {
    const llm = new DeepgramLlm(testConfig(), fakeFetch({}));
    await assert.rejects(collect(llm.stream([{ role: "user", content: "x" }])), /DEEPGRAM_API_KEY/);
  });
});

describe("LLM_PRIMARY — boot", () => {
  function loadWith(env: Record<string, string>): ReturnType<typeof loadConfig> {
    const saved = process.env;
    try {
      process.env = { SARVAM_API_KEY: "k", ...env };
      return loadConfig();
    } finally {
      process.env = saved;
    }
  }

  it("is Sarvam when nothing is set", () => {
    assert.equal(loadWith({}).llm.primary, "sarvam");
  });
  it("reads deepgram, in any case, with a key", () => {
    assert.equal(
      loadWith({ LLM_PRIMARY: " Deepgram ", DEEPGRAM_API_KEY: "dg" }).llm.primary,
      "deepgram",
    );
  });
  it("refuses anything else, groq included", () => {
    assert.throws(
      () => loadWith({ LLM_PRIMARY: "groq", GROQ_API_KEY: "g" }),
      /LLM_PRIMARY must be/,
    );
    assert.throws(() => loadWith({ LLM_PRIMARY: "deepgramm" }), /LLM_PRIMARY must be/);
  });
  it("refuses Deepgram with no key", () => {
    assert.throws(() => loadWith({ LLM_PRIMARY: "deepgram" }), /requires DEEPGRAM_API_KEY/);
  });
});
