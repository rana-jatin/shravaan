/**
 * OpenAiCompatLlm against canned streams. No network, and no Azure or AWS account
 * was involved: this pins the request each deployment style should produce and the
 * parts of the stream that differ by vendor (Azure's leading frame with no choices).
 * Whether a real deployment behaves is `npm run verify:llm -- --provider openai`.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "@sp-i/shared/config/env.ts";
import { OpenAiCompatLlm } from "../src/providers/openai-compat-llm.ts";
import {
  EmptyCompletionError,
  RateLimitError,
  type StreamChunk,
} from "../src/providers/llm-client.ts";
import { testConfig } from "./helpers.ts";

const sse = (...frames: Array<object | "[DONE]">) =>
  frames.map((f) => `data: ${f === "[DONE]" ? f : JSON.stringify(f)}\n\n`).join("");
const text = (content: string) => ({ choices: [{ index: 0, delta: { content } }] });
const finish = (reason: string) => ({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });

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
async function collect(it: AsyncGenerator<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = [];
  for await (const c of it) out.push(c);
  return out;
}
const ask = [{ role: "user" as const, content: "x" }];

const azure = () =>
  testConfig({
    openaiCompat: {
      base: "https://res.openai.azure.com/openai/deployments/gpt41/",
      apiKey: "az-key",
      model: "gpt-4.1",
      auth: "api-key",
      query: "api-version=2024-10-21",
    },
  });
const bedrock = () =>
  testConfig({
    openaiCompat: {
      base: "https://bedrock-mantle.ap-south-1.api.aws/v1",
      apiKey: "br-key",
      model: "openai.gpt-oss-120b",
      auth: "bearer",
      query: "",
    },
  });

describe("openai-compatible llm — the request", () => {
  it("builds Azure's classic URL and sends the api-key header", async () => {
    const seen: Seen[] = [];
    const llm = new OpenAiCompatLlm(
      azure(),
      fakeFetch({ body: sse(text("hi"), finish("stop"), "[DONE]") }, seen),
    );
    await collect(llm.stream(ask));
    assert.equal(
      seen[0]!.url,
      "https://res.openai.azure.com/openai/deployments/gpt41/chat/completions?api-version=2024-10-21",
    );
    assert.equal(seen[0]!.headers["api-key"], "az-key");
    assert.equal("Authorization" in seen[0]!.headers, false);
    assert.equal(seen[0]!.body["model"], "gpt-4.1");
  });

  it("builds Bedrock's URL and sends a Bearer token", async () => {
    const seen: Seen[] = [];
    const llm = new OpenAiCompatLlm(
      bedrock(),
      fakeFetch({ body: sse(text("hi"), finish("stop"), "[DONE]") }, seen),
    );
    await collect(llm.stream(ask));
    assert.equal(seen[0]!.url, "https://bedrock-mantle.ap-south-1.api.aws/v1/chat/completions");
    assert.equal(seen[0]!.headers["Authorization"], "Bearer br-key");
  });

  it("sends tools and tool_choice as given, and never max_tokens", async () => {
    const seen: Seen[] = [];
    const tool = {
      type: "function" as const,
      function: {
        name: "get_time",
        description: "t",
        parameters: { type: "object", properties: {} },
      },
    };
    const llm = new OpenAiCompatLlm(
      azure(),
      fakeFetch({ body: sse(text("a"), finish("stop"), "[DONE]") }, seen),
    );
    await collect(llm.stream(ask, { tools: [tool], toolChoice: "none", maxTokens: 700 }));
    assert.equal(seen[0]!.body["tool_choice"], "none");
    assert.equal("max_tokens" in seen[0]!.body, false);
    assert.equal((seen[0]!.body["tools"] as unknown[]).length, 1);
  });

  it("sends reasoning_effort only when one is set", async () => {
    const seen: Seen[] = [];
    const body = sse(text("a"), finish("stop"), "[DONE]");
    await collect(new OpenAiCompatLlm(azure(), fakeFetch({ body }, seen)).stream(ask));
    assert.equal("reasoning_effort" in seen[0]!.body, false);

    const cfg = testConfig({
      openaiCompat: { ...azure().openaiCompat, reasoningEffort: "minimal" },
    });
    await collect(new OpenAiCompatLlm(cfg, fakeFetch({ body }, seen)).stream(ask));
    assert.equal(seen[1]!.body["reasoning_effort"], "minimal");
  });

  it("does not send tool_choice with no tools", async () => {
    const seen: Seen[] = [];
    const llm = new OpenAiCompatLlm(
      azure(),
      fakeFetch({ body: sse(text("a"), finish("stop"), "[DONE]") }, seen),
    );
    await collect(llm.stream(ask, { toolChoice: "auto" }));
    assert.equal("tool_choice" in seen[0]!.body, false);
  });
});

describe("openai-compatible llm — the stream", () => {
  it("skips Azure's leading frame, which has no choices", async () => {
    const filter = { choices: [], prompt_filter_results: [{ prompt_index: 0 }] };
    const llm = new OpenAiCompatLlm(
      azure(),
      fakeFetch({ body: sse(filter, text("Hel"), text("lo"), finish("stop"), "[DONE]") }),
    );
    const out = await collect(llm.stream(ask));
    assert.deepEqual(out, [
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
    ]);
  });

  it("reassembles a fragmented tool call", async () => {
    const frag = (args: string, extra: object = {}) => ({
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { arguments: args }, ...extra }] },
        },
      ],
    });
    const llm = new OpenAiCompatLlm(
      azure(),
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
    const out = await collect(llm.stream(ask));
    assert.deepEqual(out, [
      { type: "tool_call", id: "c1", name: "recall", args: { query: "sister" } },
    ]);
  });

  it("does not run a tool call from a stream that broke off", async () => {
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
    const llm = new OpenAiCompatLlm(azure(), fakeFetch({ body: sse(text("Noting"), broken) }));
    const out = await collect(llm.stream(ask));
    assert.deepEqual(out, [{ type: "text", text: "Noting" }]);
  });

  it("raises EmptyCompletionError for a stream that said nothing", async () => {
    const llm = new OpenAiCompatLlm(azure(), fakeFetch({ body: sse(finish("stop"), "[DONE]") }));
    await assert.rejects(collect(llm.stream(ask)), EmptyCompletionError);
  });

  it("maps a 429 to the retryable error and other statuses to a plain one", async () => {
    await assert.rejects(
      collect(new OpenAiCompatLlm(azure(), fakeFetch({ status: 429 })).stream(ask)),
      RateLimitError,
    );
    await assert.rejects(
      collect(new OpenAiCompatLlm(azure(), fakeFetch({ status: 401, body: "denied" })).stream(ask)),
      /401 denied/,
    );
  });
});

describe("LLM_PRIMARY=openai — boot", () => {
  function loadWith(env: Record<string, string>) {
    const saved = process.env;
    try {
      process.env = { SARVAM_API_KEY: "k", ...env };
      return loadConfig();
    } finally {
      process.env = saved;
    }
  }
  const full: Record<string, string> = {
    LLM_PRIMARY: "openai",
    OPENAI_COMPAT_BASE: "https://x/v1",
    OPENAI_COMPAT_API_KEY: "k",
    OPENAI_COMPAT_MODEL: "m",
  };

  it("loads with all three set", () => {
    const cfg = loadWith(full);
    assert.equal(cfg.llm.primary, "openai");
    assert.equal(cfg.openaiCompat.auth, "bearer");
  });
  it("names whichever of the three is missing", () => {
    for (const name of ["OPENAI_COMPAT_BASE", "OPENAI_COMPAT_API_KEY", "OPENAI_COMPAT_MODEL"]) {
      const env = { ...full };
      delete env[name];
      assert.throws(() => loadWith(env), new RegExp(`requires ${name}`));
    }
  });
  it("refuses an auth scheme it does not know", () => {
    assert.throws(() => loadWith({ ...full, OPENAI_COMPAT_AUTH: "basic" }), /OPENAI_COMPAT_AUTH/);
  });
});
