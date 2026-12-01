/**
 * Groq chat client, streaming — the LLM behind the mobile app's TEXT chat mode,
 * and nowhere else.
 *
 * NEVER ON THE VOICE PATH. ADR 0003 chose Sarvam-105B for the turn loop
 * specifically for residency: every hop of a spoken conversation stays in
 * India. Groq Cloud publishes no India region, so this client lives beside
 * `SarvamLlm` rather than instead of it — `ai/src/orchestrator/session.ts`
 * never imports this file, and `createLlm` (./factories.ts) never returns
 * one. The only thing that constructs a `GroqLlm` is the mobile app's typed
 * text endpoint (`backend/src/composition/chat.ts`), gated off by default
 * behind `cfg.groq.enabled` (see shared/src/config/env.ts, .env.example).
 *
 * Groq's own selling point is inference speed, so this is deliberately the
 * simpler of the two LLM clients: no tool-calling (the mobile chat endpoint
 * sends none).
 *
 * ⚠ SEND `maxTokens`, ALWAYS, ON THE FREE TIER. It rations OUTPUT tokens per
 * minute (1000 on the key this was measured against), and the check is made
 * against Groq's ESTIMATE of the request's output — not what the reply turns
 * out to cost. A vision request with no `max_tokens` was estimated at 1886 and
 * refused with a 429 before the model ran at all. `chat.ts` therefore always
 * passes one; see the constant there.
 *
 * THE DEFAULT MODEL REASONS, AND THAT IS FINE HERE — UNLIKE SARVAM. Every
 * `llama-3.3-*` chat model has been retired from this account's tier; what is
 * left (`openai/gpt-oss-20b` et al) is OpenAI's open-weight reasoning family.
 * Measured live: it streams reasoning as its OWN delta field —
 * `delta.reasoning` with `delta.channel:"analysis"` — never mixed into
 * `delta.content`, unlike Sarvam's `sarvam-105b` addendum (ADR 0003) where a
 * stray `</think>` could reach `content` directly. Reading only `content`
 * below is therefore already correct with no filter needed; the cost is
 * latency, not correctness — a trivial "say hello" measured ~38 reasoning
 * deltas before the 2 tokens that were actually the answer. Acceptable for a
 * typed reply nobody is waiting on in real time the way a voice turn is; if
 * GROQ_MODEL is ever pointed at a model that DOES mix reasoning into
 * `content` (not observed on Groq's current lineup), this client would speak
 * it verbatim and needs a filter first.
 *
 * THE VISION MODEL WAS CHECKED SEPARATELY, because it is a different family.
 * `qwen/qwen3.8-27b` lists "reasoning" among its `supported_features`, and
 * Qwen3 is the family where thinking arrives inside `content` as `<think>`.
 * Measured 2026-09-27 with `npm run verify:vision`, which reads the raw stream
 * rather than this client: across every call, zero deltas carried a reasoning
 * field, no reply contained `<think>`, and every one finished `stop` well
 * under the cap. So no filter here either — but that probe is the check to
 * rerun if GROQ_VISION_MODEL changes.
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

/**
 * One piece of a multimodal user message, in OpenAI's shape — which Groq
 * speaks directly.
 *
 * `image_url.url` is a `data:image/…;base64,…` URL rather than a link: the
 * phone holds the photo, and handing Groq a URL would mean hosting it
 * somewhere first. See backend/src/composition/chat.ts for the validation.
 */
export type GroqContentPart =
  { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

/**
 * `ChatMessage`, widened so a user turn may carry image parts.
 *
 * DELIBERATELY NOT A CHANGE TO `ChatMessage` ITSELF. That type is the voice
 * turn loop's contract with `SarvamLlm` (session.ts, the tool rounds, every
 * fake in the test suite); widening `content` there would put "this might be
 * an array of parts" into every one of those call sites to serve a surface
 * none of them touch.
 */
export type GroqMessage = ChatMessage | { role: "user"; content: GroqContentPart[] };

/** `StreamOptions`, plus the one thing only this client needs. */
export type GroqStreamOptions = StreamOptions & {
  /**
   * Overrides `cfg.groq.model` for this request alone — how an image gets
   * routed to `cfg.groq.visionModel` without a second client.
   */
  model?: string;
  /**
   * OpenAI's `response_format`, passed through untouched. Only a request that
   * asks for one carries the field, so a typed reply's body is byte-for-byte
   * what it was. Used by the photo extractor (backend chat-photo.ts), which
   * needs a record and not prose.
   */
  responseFormat?: { type: "json_object" } | { type: "json_schema"; json_schema: unknown };
};

/**
 * A request Groq answered with a status that is not a success and not a rate
 * limit. Still an `Error` with the message it always had; the status is there
 * so a caller can tell "this model does not take that parameter" (400) from
 * "Groq is down" (5xx).
 */
export class GroqRequestError extends Error {
  readonly status: number;
  constructor(status: number, detail: string) {
    super(`Groq LLM request failed: ${status} ${detail}`);
    this.name = "GroqRequestError";
    this.status = status;
  }
}

/**
 * NOTE both parameters below are WIDER than `LlmClient.stream` asks for, which
 * is why `implements LlmClient` still holds: a method that accepts more than
 * the interface promises to pass is substitutable for one that accepts less.
 * So the turn loop could still be handed this client if anyone ever wanted to,
 * and chat.ts gets images and model routing without a parallel class.
 */
export class GroqLlm implements LlmClient {
  readonly #cfg: Config;

  constructor(cfg: Config) {
    this.#cfg = cfg;
  }

  /** Stream a completion as text deltas. Groq speaks OpenAI's SSE shape directly. */
  async *stream(
    messages: GroqMessage[],
    opts: GroqStreamOptions = {},
  ): AsyncGenerator<StreamChunk> {
    // NOT `new URL("/chat/completions", apiBase)`. GROQ_API_BASE already
    // carries a path (.../openai/v1) and a leading slash in a `new URL`
    // second argument replaces the WHOLE base path rather than appending to
    // it — measured live: it silently dropped `/openai/v1` and asked Groq
    // for `/chat/completions`, which came back 404 "Unknown request URL".
    const url = `${this.#cfg.groq.apiBase.replace(/\/+$/, "")}/chat/completions`;

    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.#cfg.groq.apiKey}`,
      },
      body: JSON.stringify({
        model: opts.model ?? this.#cfg.groq.model,
        messages,
        stream: true,
        // Typed chat sends no tools, so its request is byte-for-byte what it was.
        // The voice turn loop (LLM_PRIMARY=groq) sends them, and Groq speaks
        // OpenAI's dialect for both fields directly.
        ...(opts.tools && opts.tools.length > 0 ? { tools: opts.tools.map(toGroqTool) } : {}),
        ...(opts.toolChoice && opts.tools && opts.tools.length > 0
          ? { tool_choice: opts.toolChoice }
          : {}),
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        ...(opts.maxTokens !== undefined ? { max_tokens: opts.maxTokens } : {}),
        ...(opts.responseFormat !== undefined ? { response_format: opts.responseFormat } : {}),
      }),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });

    if (res.status === 429) {
      throw new RateLimitError("Groq rate limit hit.");
    }
    if (!res.ok) {
      throw new GroqRequestError(res.status, await res.text().catch(() => ""));
    }
    if (!res.body) throw new Error("Groq LLM response had no body");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let yielded = 0;
    let finishReason = "";
    const partialCalls = new Map<number, { id: string; name: string; args: string }>();
    const emitCalls = function* (): Generator<StreamChunk> {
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
      partialCalls.clear();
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
          yield* emitCalls();
          if (yielded === 0) throw new EmptyCompletionError(finishReason, 0);
          return;
        }

        try {
          const parsed = JSON.parse(payload) as {
            choices?: Array<{
              finish_reason?: string | null;
              delta?: {
                content?: string;
                tool_calls?: Array<{
                  index?: number;
                  id?: string;
                  function?: { name?: string; arguments?: string };
                }>;
              };
            }>;
          };
          const choice = parsed.choices?.[0];
          if (choice?.finish_reason) finishReason = choice.finish_reason;
          const content = choice?.delta?.content;
          if (content) {
            yielded++;
            yield { type: "text", text: content };
          }
          for (const tc of choice?.delta?.tool_calls ?? []) {
            const idx = tc.index ?? 0;
            const acc = partialCalls.get(idx) ?? { id: "", name: "", args: "" };
            if (tc.id) acc.id = tc.id;
            if (tc.function?.name) acc.name = tc.function.name;
            if (tc.function?.arguments) acc.args = accumulateArgs(acc.args, tc.function.arguments);
            partialCalls.set(idx, acc);
          }
        } catch {
          // A malformed SSE frame mid-stream is not worth failing a chat reply over.
        }
      }
    }

    // Body ended without `[DONE]` — a truncated stream. Same accounting as the
    // clean-close path above: nothing yielded is a failed turn, not a quiet one.
    // A call is acted on only if the model said it had finished.
    if (finishReason !== "") yield* emitCalls();
    if (yielded === 0) throw new EmptyCompletionError(finishReason, 0);
  }
}

/**
 * Groq validates a tool's JSON Schema where Sarvam and Deepgram do not: `required`
 * with no `properties` is a 400 ("'required' present but 'properties' is
 * missing", measured on get_time, which takes no arguments). So an object schema
 * gets an explicit empty `properties`, and an empty `required` is dropped.
 */
function toGroqTool(t: ToolSchema): unknown {
  const p = t.function.parameters;
  if (typeof p !== "object" || p === null) return t;
  const params = { ...(p as Record<string, unknown>) };
  if (params["type"] === "object" && params["properties"] === undefined) params["properties"] = {};
  if (Array.isArray(params["required"]) && params["required"].length === 0)
    delete params["required"];
  return { ...t, function: { ...t.function, parameters: params } };
}
