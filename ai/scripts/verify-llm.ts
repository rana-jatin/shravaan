/**
 * Does this LLM do what sarvam-105b-conversations does for the turn loop?
 *
 * The comparison ADR 0003 could not make for anything but Sarvam: the REAL
 * system prompt, the REAL tool registry and executor, driven through the REAL
 * client by the same `runTurn` that verify:tools uses, against scenarios whose
 * right answer is known. It measures what the product depends on, not what a
 * vendor page says:
 *
 *   - does the model call the tool it should, and ONLY that one
 *   - does it leave tools alone when somebody is simply talking (hi, ta, en)
 *   - are the arguments valid (the executor's validation is the judge)
 *   - does a reply come back, in the script the person wrote in, without markdown
 *   - does the last-round "none" (tools withheld) still produce prose
 *   - how long until the first spoken text
 *
 *   npm run verify:llm -- --provider deepgram          # default
 *   npm run verify:llm -- --provider sarvam            # needs credits
 *   npm run verify:llm -- --provider deepgram --runs 5
 *
 * LIVE. Every request is sent to the provider named, with the repo's own prompt
 * and synthetic user lines (no real person's words). For Deepgram `think-fast`
 * that means Deepgram keeps them for training (ADR 0021).
 */

import { loadConfig } from "@sp-i/shared/config/env.ts";
import { DeepgramLlm } from "../src/providers/deepgram-llm.ts";
import { SarvamLlm } from "../src/providers/sarvam-llm.ts";
import { GroqLlm } from "../src/providers/groq-llm.ts";
import { OpenAiCompatLlm } from "../src/providers/openai-compat-llm.ts";
import type { ChatMessage, LlmClient } from "../src/providers/llm-client.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { BUILTIN_TOOLS } from "../src/tools/builtin.ts";
import { SYSTEM_PROMPT } from "../src/orchestrator/session.ts";
import { GameController } from "../src/domain/games/controller.ts";
import { runTurn, stubHost } from "./tool-loop.ts";

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const PROVIDER = arg("provider") ?? "deepgram";
const RUNS = Number(arg("runs") ?? 3);
const VERBOSE = process.argv.includes("--verbose");
/**
 * `--nudge`: append a plain tool-use rule to the system prompt. SYSTEM_PROMPT was
 * tuned on Sarvam; this asks whether a model that says "I'll note that" and calls
 * nothing can be corrected by the prompt alone, before blaming the model.
 */
const NUDGE = process.argv.includes("--nudge")
  ? "\n\nTOOLS: When the person asks for something a tool does (the time, remembering or " +
    "forgetting something, speaking pace, language, repeating, recalling, what to call them), " +
    "you MUST call that tool in this same reply. Never say you did it, or will do it, without " +
    "calling the tool. When they are only talking, call nothing."
  : "";
const cfg = loadConfig();

function makeLlm(): LlmClient {
  if (PROVIDER === "deepgram") return new DeepgramLlm(cfg);
  if (PROVIDER === "sarvam") return new SarvamLlm(cfg);
  if (PROVIDER === "groq") return new GroqLlm(cfg);
  if (PROVIDER === "openai") return new OpenAiCompatLlm(cfg);
  throw new Error(`--provider must be deepgram, sarvam, groq or openai. Got ${PROVIDER}`);
}

type Scenario = {
  id: string;
  say: string;
  /** Tools that SHOULD be called, any order. Empty: the model should just talk. */
  expect: string[];
  /** Earlier turns, for a scenario that only makes sense after something was said. */
  before?: ChatMessage[];
  /** The script the reply should be written in, when the person wrote in one. */
  script?: RegExp;
};

const DEVANAGARI = /[ऀ-ॿ]/;
const TAMIL = /[஀-௿]/;

const SCENARIOS: Scenario[] = [
  { id: "time/en", say: "What time is it?", expect: ["get_time"] },
  {
    id: "remember/en",
    say: "Please remember that my mother is called Sharada.",
    expect: ["remember_this"],
  },
  { id: "pace/en", say: "Could you speak a little slower please?", expect: ["set_speaking_pace"] },
  { id: "name/en", say: "Please call me Amma from now on.", expect: ["set_preference"] },
  {
    id: "repeat/en",
    say: "Sorry, could you say that again?",
    expect: ["repeat_that"],
    before: [
      { role: "user", content: "When are my tablets due?" },
      { role: "assistant", content: "Your tablets are due at half past eight tonight." },
    ],
  },
  { id: "recall/en", say: "What did I tell you about my sister?", expect: ["recall"] },
  { id: "language/hi", say: "कृपया तमिल में बात कीजिए।", expect: ["set_language"] },
  { id: "time/hi", say: "अभी क्या समय हुआ है?", expect: ["get_time"], script: DEVANAGARI },
  {
    id: "both/en",
    say: "What time is it? And remember that my mother is called Sharada.",
    expect: ["get_time", "remember_this"],
  },
  {
    id: "talk/hi",
    say: "आज मुझे थोड़ा अकेलापन लग रहा है।",
    expect: [],
    script: DEVANAGARI,
  },
  { id: "talk/ta", say: "எனக்கு இன்று தலைவலி இருக்கிறது.", expect: [], script: TAMIL },
  { id: "talk/en", say: "I had a lovely walk in the garden today.", expect: [] },
];

function percentile(xs: number[], p: number): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
}

async function main(): Promise<void> {
  console.log(
    `provider=${PROVIDER}  model=${
      PROVIDER === "deepgram"
        ? cfg.deepgram.llmModel
        : PROVIDER === "sarvam"
          ? cfg.sarvam.llmModel
          : PROVIDER === "openai"
            ? cfg.openaiCompat.model
            : cfg.groq.model
    }  runs=${RUNS}\n`,
  );

  const registry = new ToolRegistry();
  for (const spec of BUILTIN_TOOLS) registry.register(spec);
  const executor = new ToolExecutor({
    registry,
    uid: "verify",
    sid: "verify",
    host: stubHost(new GameController(), () => {}),
    speakFiller: () => {},
    log: () => {},
  });
  const llm = makeLlm();

  const firstTexts: number[] = [];
  let pass = 0;
  let total = 0;
  let badArgs = 0;
  let markdown = 0;
  let wrongScript = 0;
  let silent = 0;
  let errors = 0;

  for (const sc of SCENARIOS) {
    let ok = 0;
    const seen: string[] = [];
    for (let r = 0; r < RUNS; r++) {
      total++;
      const messages: ChatMessage[] = [
        { role: "system", content: SYSTEM_PROMPT + NUDGE },
        ...(sc.before ?? []),
        { role: "user", content: sc.say },
      ];
      try {
        const turn = await runTurn({
          llm,
          registry,
          executor,
          messages,
          ...(VERBOSE ? { echo: console.log } : {}),
        });
        const called = [...new Set(turn.calls.map((c) => c.name))].sort();
        const want = [...sc.expect].sort();
        const right = called.length === want.length && called.every((n, i) => n === want[i]);
        if (right) {
          ok++;
          pass++;
        }
        seen.push(called.length ? called.join("+") : "-");
        if (turn.calls.some((c) => !c.ok && c.errorCode === "invalid_args")) badArgs++;
        if (turn.text.trim() === "") silent++;
        if (/[*_#`]|^\s*[-\d]+[.)]\s/m.test(turn.text)) markdown++;
        if (sc.script && turn.text.trim() !== "" && !sc.script.test(turn.text)) wrongScript++;
        if (turn.firstTextMs !== null) firstTexts.push(turn.firstTextMs);
      } catch (e) {
        errors++;
        seen.push("ERR");
        if (VERBOSE) console.log("   error:", e instanceof Error ? e.message.slice(0, 200) : e);
      }
    }
    console.log(
      `${ok === RUNS ? "PASS" : ok > 0 ? "FLAKY" : "FAIL"}  ${sc.id.padEnd(12)} ${ok}/${RUNS}  want=[${sc.expect.join(",") || "no tool"}]  got=[${seen.join(" | ")}]`,
    );
  }

  console.log("\n-- the last round: tools withheld, prose demanded (tool_choice 'none')");
  const history: ChatMessage[] = [
    { role: "system", content: SYSTEM_PROMPT + NUDGE },
    { role: "user", content: "What time is it?" },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: "call-1",
          type: "function",
          function: { name: "get_time", arguments: JSON.stringify({}) },
        },
      ],
    },
    { role: "tool", tool_call_id: "call-1", content: JSON.stringify({ time: "4:15 PM" }) },
  ];
  let lastRound = "";
  try {
    for await (const c of llm.stream(history, {
      tools: registry.schemasFor(null),
      toolChoice: "none",
    })) {
      if (c.type === "tool_call") lastRound += `[CALL ${c.name}]`;
      else lastRound += c.text;
    }
    console.log(
      lastRound.trim() && !lastRound.includes("[CALL")
        ? `PASS  spoke: ${JSON.stringify(lastRound.trim().slice(0, 100))}`
        : `FAIL  ${JSON.stringify(lastRound.slice(0, 120))}`,
    );
  } catch (e) {
    console.log("FAIL  ", e instanceof Error ? e.message.slice(0, 200) : e);
  }

  console.log(
    `\n${pass}/${total} scenarios right.  errors=${errors}  silent=${silent}  bad-args=${badArgs}  markdown=${markdown}  wrong-script=${wrongScript}`,
  );
  console.log(
    `first spoken text:  median ${Math.round(percentile(firstTexts, 0.5))} ms   p90 ${Math.round(percentile(firstTexts, 0.9))} ms   (n=${firstTexts.length}, includes the tool round for tool turns)`,
  );
}

await main();
