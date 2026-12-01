/**
 * Deepgram's hosted LLM (think-fast), streaming, over POST /v1/think.
 *
 * WHAT THIS IS. Deepgram runs its own models behind a stateless Chat
 * Completions-shaped endpoint, `https://agent.deepgram.com/v1/think`, callable
 * with a plain HTTPS client: no Voice Agent socket, and so none of ADR 0001's
 * reasons for refusing that orchestrator. Everything below was measured against
 * a live key on 2026-12-01 (`npm run verify:llm`), not read from a page.
 *
 * EARLY ACCESS, AND SAID PLAINLY. Deepgram's own words: "available only to
 * current Deepgram contract customers", "requests run on the global endpoint
 * only", "the API can change before general availability. Do not run production
 * traffic on it." A 403 INSUFFICIENT_PERMISSIONS means the project is not
 * enrolled; the error says so rather than leaving a stack trace to explain it.
 *
 * ⚠ TRAINING. `think-fast` requires the Model Improvement Program: Deepgram
 * stores every request for training. A turn's request carries the person's
 * name, their remembered facts and (when enabled) their latest readings. The
 * only opt-out is `phonellm-mini-alpha-2-fp8` with `mip_opt_out`, which needs a
 * paid add-on (403 UNAUTHORIZED_FEATURES_REQUESTED without it) and measured
 * badly in Indic languages. This is a data-protection decision, not a default.
 *
 * WHAT THE ENDPOINT DOES NOT TAKE, and what this client does about it. It
 * "rejects any other top-level field" than eight, so:
 *
 *   max_tokens       Rejected. Nothing in the orchestrator sets it. Ignored.
 *   tool_choice      Rejected (400, measured). The turn loop uses "none" on its
 *                    last tool round to demand prose, so "none" is honoured by
 *                    leaving `tools` out of that request. "required" and a named
 *                    function cannot be honoured at all; nothing asks for them,
 *                    and asking warns instead of throwing.
 *   tools[].strict   Not a documented field of a tool. Stripped.
 *   array content    Rejected: `content` must be a plain string.
 *   `developer` role Rejected by think-fast. This client never sends one.
 *
 * STREAMING CONTRACT. `stream_options: {include_usage: true}` is REQUIRED with
 * `stream: true`. The body ends with a `choices: []` usage chunk and then
 * `data: [DONE]`; "if the model service's stream breaks off, the response ends
 * WITHOUT [DONE]. Treat a missing [DONE] as a failed request". A tool call
 * arrives whole, in ONE delta (measured), unlike Sarvam's token-by-token
 * fragments; the same accumulator handles both.
 *
 * ⚠ THINK-FAST SPEAKS BEFORE IT CALLS. Measured: "Got it, checking Delhi's
 * time." arrived as content, then the tool call. The text is yielded as text,
 * so it is spoken, ahead of the tool's own filler.
 *
 * See docs/adr/0003-llm.md (the choice this is the alternative to) and
 * docs/adr/0021-deepgram-llm.md.
 */

import type { Config } from "@sp-i/shared/config/env.ts";
import {
  EmptyCompletionError,
  RateLimitError,
  type ChatMessage,
  type LlmClient,
  type StreamChunk,
  type StreamOptions,
  type ToolSchema,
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

export class DeepgramLlm implements LlmClient {
  readonly #cfg: Config;
  readonly #fetch: typeof fetch;

  /** `fetchFn` is the injectable seam: a test hands in a canned SSE body. */
  constructor(cfg: Config, fetchFn: typeof fetch = fetch) {
    this.#cfg = cfg;
    this.#fetch = fetchFn;
  }

  async *stream(messages: ChatMessage[], opts: StreamOptions = {}): AsyncGenerator<StreamChunk> {
    const key = this.#cfg.deepgram.apiKey;
    if (key === null) throw new Error("DeepgramLlm needs DEEPGRAM_API_KEY");

    const offered = opts.tools ?? [];
    if (opts.toolChoice === "required" || typeof opts.toolChoice === "object") {
      opts.onWarn?.("tool_choice cannot be honoured on Deepgram's think endpoint", {
        asked: typeof opts.toolChoice === "string" ? opts.toolChoice : "a named function",
        detail: "the endpoint rejects the field; the model decides whether to call a tool",
      });
    }
    // "none" is the one form the turn loop uses (the last tool round must speak).
    // The endpoint has no such field, so the tools are simply not offered.
    const tools = opts.toolChoice === "none" ? [] : offered;

    const url = `${this.#cfg.deepgram.llmBase.replace(/\/+$/, "")}/v1/think`;
    const res = await this.#fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Token ${key}` },
      body: JSON.stringify({
        model: this.#cfg.deepgram.llmModel,
        messages,
        stream: true,
        // Required with `stream: true`, and the only value it accepts.
        stream_options: { include_usage: true },
        ...(tools.length > 0 ? { tools: tools.map(toWireTool) } : {}),
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        ...(this.#cfg.deepgram.llmMipOptOut ? { mip_opt_out: true } : {}),
      }),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });

    if (res.status === 429) {
      // Deepgram's only published limit is concurrency: "the project is at its
      // concurrency limit". There is no per-minute figure to quote.
      throw new RateLimitError(
        "Deepgram think endpoint is at its concurrency limit (429). Retrying shortly.",
      );
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const hint =
        res.status === 403 ? " (is this project enrolled in Deepgram's LLM Early Access?)" : "";
      throw new Error(`LLM request failed: ${res.status} ${body}${hint}`);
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
        // One bad frame is not worth a live conversation.
        return;
      }
      const choice = frame.choices?.[0];
      if (!choice) return; // the trailing usage chunk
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

    // A call is only safe to act on once the model said it was finished. A stream
    // that broke off mid-arguments would otherwise run a tool with half a
    // payload, which is how a companion mis-files somebody's medicine.
    const complete = sawDone || finishReason !== "";
    if (complete) {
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
    if (!sawDone && finishReason === "") {
      // Text already reached the speaker, so the turn is not retried; say so.
      opts.onWarn?.("the stream ended without [DONE]", {
        detail: "Deepgram marks that as a failed request; what was said stands",
      });
    }
  }
}

/** Only the three fields the endpoint documents on a tool. */
function toWireTool(t: ToolSchema): unknown {
  return {
    type: "function",
    function: {
      name: t.function.name,
      description: t.function.description,
      parameters: t.function.parameters,
    },
  };
}
