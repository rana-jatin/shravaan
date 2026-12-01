/**
 * One conversational turn through the real tool path: SarvamLlm, ToolRegistry
 * and ToolExecutor, wired as session.ts wires them, with no audio.
 *
 * Shared by the live `verify:*` scripts. It lives outside src/ because nothing
 * in the product runs a turn this way — the session does, with barge-in, a
 * speakability gate and a TTS stream — and a second copy of the turn loop in
 * src/ would drift from the first. What this reproduces is exactly the part
 * a script needs to measure: which tool the model chose, what it passed, what
 * the executor made of it, and what the model said afterwards.
 *
 * Kept in step with session.ts by hand on three points, each of which changes
 * what the model does: MAX_TOOL_ROUNDS, `tool_choice: "none"` on the last
 * round, and a failed call fed back as `{error: code}`.
 */

import type { ChatMessage, LlmClient } from "../src/providers/llm-client.ts";
import { MAX_TOOL_ROUNDS } from "../src/orchestrator/session-deps.ts";
import type { ToolExecutor } from "../src/tools/executor.ts";
import type { ToolRegistry } from "../src/tools/registry.ts";
import type { SessionToolHost } from "../src/tools/types.ts";
import type { GameController } from "../src/domain/games/controller.ts";

export type LoopCall = {
  round: number;
  name: string;
  /** What the model sent, after the client's JSON repair and before validation. */
  args: Record<string, unknown>;
  ok: boolean;
  data?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
  elapsedMs: number;
};

export type LoopTurn = {
  /** Model requests made — a round that called tools, plus the one that spoke. */
  requests: number;
  calls: LoopCall[];
  /** Everything the model said across every round, in order. */
  text: string;
  /** From sending the first request to the first spoken text, if any came. */
  firstTextMs: number | null;
  totalMs: number;
  warnings: string[];
};

/**
 * A session host that records instead of acting. Nothing a live probe does
 * should change a real person's state, so every mutating verb only prints.
 */
export function stubHost(games: GameController, print = console.log): SessionToolHost {
  return {
    lastAgentReply: () => "I said your tablets are at half past eight.",
    requestLanguage: (code) => ({ switched: true, language: code }),
    pace: () => 1.0,
    setPace: (p) => p,
    remembers: () => true,
    savePreference: async (patch) => {
      print(`   [host] save preference: ${JSON.stringify(patch)}`);
      return { saved: true, preferences: {} };
    },
    // A probe has no device and so no verdict: the answer that withholds nothing.
    speaker: () => "unknown",
    voiceId: () => null,
    enrolVoice: () => ({ started: false, reason: "device_cannot_verify" }),
    forgetVoice: () => Promise.reject(new Error("this device does not verify voices")),
    requestEnd: () => print("   [host] end requested"),
    rememberFact: (text, kind) => print(`   [host] remember (${kind}): ${text}`),
    forgetFacts: async () => ({ forgotten: 0, texts: [] }),
    recallFacts: async () => [],
    recentMood: async () => null,
    timezone: () => "Asia/Kolkata",
    playMedia: (req) => print(`   [host] play ${req.source}: ${req.title}`),
    recentMedia: () => [],
    stopMedia: (reason) => print(`   [host] stop media (${reason})`),
    games: () => games,
  };
}

/**
 * Run one user turn to a spoken answer. `messages` already ends with the
 * user's message and is extended in place — assistant tool calls, tool
 * results, and the final assistant text — so a second turn continues the same
 * conversation, which is how a follow-up question is tested.
 */
export async function runTurn(opts: {
  llm: LlmClient;
  registry: ToolRegistry;
  executor: ToolExecutor;
  messages: ChatMessage[];
  /** Prints each round as it happens, in the verify:tools format. */
  echo?: (line: string) => void;
}): Promise<LoopTurn> {
  const { llm, registry, executor, messages, echo } = opts;
  const started = performance.now();
  const turn: LoopTurn = {
    requests: 0,
    calls: [],
    text: "",
    firstTextMs: null,
    totalMs: 0,
    warnings: [],
  };

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const calls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
    let text = "";
    turn.requests++;

    for await (const chunk of llm.stream(messages, {
      tools: registry.schemasFor(null),
      toolChoice: round < MAX_TOOL_ROUNDS ? "auto" : "none",
      onWarn: (m, extra) => turn.warnings.push(`${m} ${JSON.stringify(extra)}`),
    })) {
      if (chunk.type === "text") {
        if (turn.firstTextMs === null && chunk.text.trim() !== "") {
          turn.firstTextMs = performance.now() - started;
        }
        text += chunk.text;
      } else {
        calls.push({ id: chunk.id, name: chunk.name, args: chunk.args });
      }
    }

    turn.text += text;
    if (text.trim()) echo?.(`   round ${round} said: ${JSON.stringify(text.trim())}`);
    if (calls.length === 0) {
      messages.push({ role: "assistant", content: text });
      break;
    }

    echo?.(
      `   round ${round} called: ${calls.map((c) => `${c.name}(${JSON.stringify(c.args)})`).join(", ")}`,
    );

    // Concurrently, exactly as session.#runTools does.
    const results = await Promise.all(
      calls.map((c) =>
        executor.execute(
          { call_id: c.id, name: c.name, args: c.args },
          { language: "en-IN", jsonContext: null },
        ),
      ),
    );
    results.forEach((r, i) => {
      echo?.(
        `   -> ${r.name} ${r.ok ? `ok ${JSON.stringify(r.data)}` : `FAILED ${r.error.code}: ${r.error.message}`} (${r.elapsed_ms}ms)`,
      );
      turn.calls.push({
        round,
        name: r.name,
        args: calls[i]!.args,
        ok: r.ok,
        ...(r.ok ? { data: r.data } : { errorCode: r.error.code, errorMessage: r.error.message }),
        elapsedMs: r.elapsed_ms,
      });
    });

    messages.push({
      role: "assistant",
      content: text,
      tool_calls: calls.map((c) => ({
        id: c.id,
        type: "function",
        function: { name: c.name, arguments: JSON.stringify(c.args) },
      })),
    });
    for (const r of results) {
      messages.push({
        role: "tool",
        tool_call_id: r.call_id,
        content: JSON.stringify(r.ok ? r.data : { error: r.error.code }),
      });
    }
  }

  turn.totalMs = performance.now() - started;
  return turn;
}
