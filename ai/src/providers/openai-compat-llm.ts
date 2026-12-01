/**
 * Any OpenAI-compatible chat endpoint, streaming, with tools: Azure OpenAI,
 * Amazon Bedrock's OpenAI-compatible endpoint, or anything else that speaks
 * `POST {base}/chat/completions`.
 *
 * NOTHING HERE HAS BEEN RUN AGAINST A LIVE AZURE OR AWS ACCOUNT. No credentials
 * for either exist on the machine this was written on; the tests use a canned
 * stream. `npm run verify:llm -- --provider openai` is the measurement, and until
 * it has been run against the deployment in question this client is a hypothesis
 * about a dialect, not a verified provider.
 *
 * ONE CLIENT, AND WHY IT IS NOT FIVE. The three things that differ between the
 * endpoints are all in config, not code:
 *
 *   base     Azure (deployment in the path):
 *              https://RES.openai.azure.com/openai/deployments/DEPLOYMENT
 *            Azure (v1 surface):  https://RES.openai.azure.com/openai/v1
 *            Bedrock:             https://bedrock-mantle.REGION.api.aws/v1
 *   auth     Azure's classic surface wants an `api-key` header; Bedrock and
 *            Azure's v1 surface take `Authorization: Bearer`.
 *   query    Azure's classic surface needs `api-version=...` on every call.
 *
 * The request is the plain Chat Completions body: `tools` and ALL FOUR
 * `tool_choice` forms go through as sent (unlike Deepgram's endpoint, which
 * rejects the field), `max_tokens` is never sent (newer Azure models reject it in
 * favour of `max_completion_tokens`, and nothing in the orchestrator sets it).
 *
 * ⚠ A REASONING MODEL IS THE WRONG CHOICE FOR A VOICE TURN, whatever the vendor.
 * Sarvam's reasoning variant took ~12.8 s to its first word and the Groq gpt-oss
 * deployment ~3 s (ADR 0003 addendum, ADR 0021); the streaming design buys nothing
 * if the first clause cannot start. Pick a chat model that does not think first.
 * Reasoning text, where a vendor streams it as its own field, is never read here.
 */

import type { Config } from "@sp-i/shared/config/env.ts";
import {
  EmptyCompletionError,
  RateLimitError,
  type ChatMessage,
  type LlmClient,
  type StreamChunk,
  type StreamOptions,
} from "./llm-client.ts";
import { accumulateArgs, parseToolArgs } from "./sarvam-llm.ts";

type Frame = {
  choices?: Array<{
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
};

export class OpenAiCompatLlm implements LlmClient {
  readonly #cfg: Config;
  readonly #fetch: typeof fetch;

  constructor(cfg: Config, fetchFn: typeof fetch = fetch) {
    this.#cfg = cfg;
    this.#fetch = fetchFn;
  }

  /** The full request URL, so a test (and a boot log) can see exactly what is called. */
  url(): string {
    const c = this.#cfg.openaiCompat;
    const q = c.query.replace(/^\?/, "");
    return `${c.base.replace(/\/+$/, "")}/chat/completions${q === "" ? "" : `?${q}`}`;
  }

  async *stream(messages: ChatMessage[], opts: StreamOptions = {}): AsyncGenerator<StreamChunk> {
    const c = this.#cfg.openaiCompat;
    if (c.apiKey === null) throw new Error("OpenAiCompatLlm needs OPENAI_COMPAT_API_KEY");

    const tools = opts.tools ?? [];
    const res = await this.#fetch(this.url(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(c.auth === "api-key"
          ? { "api-key": c.apiKey }
          : { Authorization: `Bearer ${c.apiKey}` }),
      },
      body: JSON.stringify({
        model: c.model,
        messages,
        stream: true,
        ...(tools.length > 0 ? { tools } : {}),
        // Only meaningful alongside `tools`; sending it bare is a request to
        // choose from nothing.
        ...(opts.toolChoice && tools.length > 0 ? { tool_choice: opts.toolChoice } : {}),
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        ...(c.reasoningEffort !== "" ? { reasoning_effort: c.reasoningEffort } : {}),
      }),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });

    if (res.status === 429) {
      throw new RateLimitError(
        "OpenAI-compatible endpoint rate limit hit (429); the retry-after header says when.",
      );
    }
    if (!res.ok) {
      throw new Error(`LLM request failed: ${res.status} ${await res.text().catch(() => "")}`);
    }
    if (!res.body) throw new Error("LLM response had no body");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const partialCalls = new Map<number, { id: string; name: string; args: string }>();
    let yielded = 0;
    let finishReason = "";
    let sawDone = false;

    const handle = function* (payload: string): Generator<StreamChunk> {
      let frame: Frame;
      try {
        frame = JSON.parse(payload) as Frame;
      } catch {
        return; // one bad frame is not worth a live conversation
      }
      // Azure's first frame can carry content-filter results and no `choices`.
      const choice = frame.choices?.[0];
      if (!choice) return;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta;
      if (!delta) return;
      if (delta.content) {
        yielded++;
        yield { type: "text", text: delta.content };
      }
      for (const tc of delta.tool_calls ?? []) {
        const idx = tc.index ?? 0;
        const acc = partialCalls.get(idx) ?? { id: "", name: "", args: "" };
        if (tc.id) acc.id = tc.id;
        if (tc.function?.name) acc.name = tc.function.name;
        if (tc.function?.arguments) acc.args = accumulateArgs(acc.args, tc.function.arguments);
        partialCalls.set(idx, acc);
      }
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") {
          sawDone = true;
          continue;
        }
        yield* handle(payload);
      }
    }

    // A tool call is acted on only once the model said it had finished: half a
    // payload run as a tool is how a medicine gets filed wrong.
    if (sawDone || finishReason !== "") {
      for (const [, acc] of partialCalls) {
        if (acc.name === "") continue;
        yielded++;
        yield {
          type: "tool_call",
          id: acc.id || `call-${acc.name}`,
          name: acc.name,
          args: parseToolArgs(acc.args, acc.name, opts.onWarn),
        };
      }
    } else if (partialCalls.size > 0) {
      opts.onWarn?.("a tool call was cut off and dropped", {
        detail: "the stream ended with no finish_reason and no [DONE]",
      });
    }
    if (yielded === 0) throw new EmptyCompletionError(finishReason, 0);
  }
}
