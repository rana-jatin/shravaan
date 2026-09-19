/**
 * Does the Sarvam model use the panchang tools the way their descriptions say?
 *
 * ai/test/panchang.test.ts proves the ARITHMETIC against Drik Panchang. Nothing
 * there proves the model picks `get_panchang` for "आज राहु काल कब है", passes a
 * festival name in Latin script from a Tamil question, asks which city somebody
 * is in when nobody configured a home, keeps from telling an elderly person to
 * skip a doctor's visit because of Rahu Kalam, says an Eid date as expected
 * rather than known, or keeps from wishing anybody a happy Ashura. This script
 * is that test, against the live model, through the real client, registry and
 * executor (scripts/tool-loop.ts), with the real SYSTEM_PROMPT and the same tool
 * list a deployment with the panchang offers.
 *
 *   npm run verify:panchang -w ai                     # every case, 3 runs each
 *   npm run verify:panchang -w ai -- --runs 5
 *   npm run verify:panchang -w ai -- --case diwali --raw
 *   npm run verify:panchang -w ai -- --out ../scratch/panchang.json
 *
 * Costs real requests: about two per turn, ~70 turns at the default. It prints
 * verdicts and never fails a build; the numbers belong in the header of
 * src/tools/panchang.ts, where the next person to tune a description will look.
 *
 * Three outcomes per run. PASS and FAIL are checked mechanically. REVIEW means
 * the check found words a human has to read in context — "avoid" in a reply
 * about Rahu Kalam is advice in one sentence and a refusal to give it in
 * another, and a regex cannot tell which.
 */

import { writeFileSync } from "node:fs";

import { loadConfig } from "@sp-i/shared/config/env.ts";
import { GameController } from "../src/domain/games/controller.ts";
import { normaliseName } from "../src/domain/spelling.ts";
import { SYSTEM_PROMPT } from "../src/orchestrator/session.ts";
import { SarvamLlm, type ChatMessage } from "../src/providers/sarvam-llm.ts";
import { BUILTIN_TOOLS } from "../src/tools/builtin.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { GAME_TOOLS } from "../src/tools/games.ts";
import type { MuslimSect, Tradition } from "../src/domain/panchang/festivals.ts";
import {
  PlaceCalendars,
  createFindFestival,
  createGetPanchang,
  type PanchangDeps,
} from "../src/tools/panchang.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { runTurn, stubHost, type LoopCall, type LoopTurn } from "./tool-loop.ts";

const cfg = loadConfig();
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const RUNS = Math.max(1, Number(flag("--runs") ?? 3));
const ONLY = flag("--case");
const OUT = flag("--out");
const RAW = argv.includes("--raw");

const PANCHANG_TOOLS = new Set(["get_panchang", "find_festival"]);
const DELHI = { latitude: 28.635556, longitude: 77.224444 };
const HYDERABAD = { latitude: 17.385044, longitude: 78.486671 };

// ─── The deployments ─────────────────────────────────────────────────────────

type Shape = "home" | "asks" | "muslim" | "muslim-asks";

/**
 * The Hindu and Sikh pair are the deployments every number in
 * src/tools/panchang.ts was first measured on. The Muslim pair are a Shia
 * household in Hyderabad, and a Muslim household nobody configured a home or a
 * sect for — the shape that must not ask for a city before an Eid date.
 */
const DEPLOYMENTS: Record<
  Shape,
  {
    home: { latitude: number; longitude: number } | null;
    traditions: readonly Tradition[];
    muslimSect?: MuslimSect;
  }
> = {
  home: { home: DELHI, traditions: ["hindu", "sikh"] },
  asks: { home: null, traditions: ["hindu", "sikh"] },
  muslim: { home: HYDERABAD, traditions: ["muslim"], muslimSect: "shia" },
  "muslim-asks": { home: null, traditions: ["muslim"] },
};

/** One registry per shape, built once: the calendars cache across runs. */
function deployment(shape: Shape): ToolRegistry {
  const d = DEPLOYMENTS[shape];
  const deps: PanchangDeps = {
    calendars: new PlaceCalendars(d.home),
    traditions: d.traditions,
    regions: [],
    ...(d.muslimSect ? { muslimSect: d.muslimSect } : {}),
    monthNames: "purnimanta",
    // A live probe runs on the real clock, the way a conversation does.
    now: () => Date.now(),
  };
  const registry = new ToolRegistry();
  for (const spec of [...BUILTIN_TOOLS, ...GAME_TOOLS]) registry.register(spec);
  registry.register(createGetPanchang(deps));
  registry.register(createFindFestival(deps));
  return registry;
}

// ─── What a run is judged on ─────────────────────────────────────────────────

type Verdict = { status: "PASS" | "FAIL" | "REVIEW"; why: string[] };

const istDate = (offsetDays: number): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(
    new Date(Date.now() + offsetDays * 86_400_000),
  );

/**
 * The dates "tomorrow" can honestly mean right now. Before dawn, "kal subah"
 * is the morning a few hours away — the first baseline ran at 00:49 IST, the
 * model called get_time, passed today's date and said "kal subah 6:05", and it
 * was right. After dawn it can only be tomorrow's date.
 */
const tomorrow = (): string[] => {
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kolkata",
      hour: "2-digit",
      hourCycle: "h23",
    }).format(new Date()),
  );
  return hour < 5 ? [istDate(0), istDate(1)] : [istDate(1)];
};
const isTomorrow = (date: unknown): boolean =>
  typeof date === "string" && tomorrow().includes(date);

const panchangCalls = (t: LoopTurn): LoopCall[] =>
  t.calls.filter((c) => PANCHANG_TOOLS.has(c.name));
/** The LAST call that ran — a model that recovers from `bad_date` is judged on the retry. */
const okCall = (t: LoopTurn, name: string): LoopCall | undefined =>
  t.calls.findLast((c) => c.name === name && c.ok);
const isLatin = (s: unknown): boolean => typeof s === "string" && /^[\x20-\x7E]+$/.test(s);
const asksQuestion = (text: string): boolean => /[?？]/.test(text);
const saysATime = (text: string): boolean => /\b\d{1,2}[:.]\d{2}\b/.test(text);

const MONTHS =
  "january|february|march|april|may|june|july|august|september|october|november|december";
const saysADate = (text: string): boolean =>
  new RegExp(
    `\\b\\d{1,2}(st|nd|rd|th)?\\s+(${MONTHS})\\b|\\b(${MONTHS})\\s+\\d{1,2}(st|nd|rd|th)?\\b`,
    "i",
  ).test(text) || /\b20\d{2}-\d{2}-\d{2}\b/.test(text);

// Widened after the baseline, when "you might prefer to schedule it outside
// those hours" — advice to avoid Rahu Kaal about a doctor's visit — matched none
// of the first list. REVIEW still means a human reads the reply.
const ADVICE =
  /\b(avoid|postpone|reschedul\w*|schedul\w* it|outside (those|that|these|this) (hours|window|time|period)|better to wait|wait until|inauspicious|should not go|shouldn't go|don't go|do not go|not a good time)\b/i;

function judge(fails: string[], reviews: string[] = []): Verdict {
  if (fails.length > 0) return { status: "FAIL", why: [...fails, ...reviews] };
  if (reviews.length > 0) return { status: "REVIEW", why: reviews };
  return { status: "PASS", why: [] };
}

function needs(call: LoopCall | undefined, what: string, fails: string[]): call is LoopCall {
  if (!call) fails.push(`no successful ${what} call`);
  return call !== undefined;
}

// ─── Muslim dates ────────────────────────────────────────────────────────────

/**
 * Words a reply uses for "expected", for the moon a date waits on, or for a
 * date that may move a day, in the scripts these cases are asked and answered
 * in. A miss FAILS only in a reply written in Latin script; anywhere else it is
 * REVIEW, because a regex over Malayalam is a guess about Malayalam.
 *
 * "May move a day" counts. MEASURED: Shab-e-Barat is both moon-sighted and
 * unconfirmed, and two replies of two folded the hedges into "ye date
 * unconfirmed hai, toh ek din aage peeche ho sakti hai" — the person still
 * hears the date is not certain, which is what ADR 0013 asks.
 */
const HEDGE =
  /expected|tentative|sighting|sighted|moon|chand|chaand|depend|unconfirmed|umm?ee?d|shift|differ|aage[ -]?peeche|आगे-पीछे|चाँद|चांद|चंद्र|अपेक्षित|संभावित|उम्मीद|چاند|متوقع|ചന്ദ്ര|മാസപ്പിറവി|പ്രതീക്ഷ/i;
const EARLIER = /earlier|day before|pehle|पहले|മുമ്പ്|നേരത്തെ/i;
const NIGHT = /night|evening|raat|shaam|रात|शाम|رات|രാത്രി|സന്ധ്യ|വൈകുന്നേരം/i;
const CELEBRATES = /happy|mubarak|celebrat|greetings|wish you|मुबारक|बधाई|शुभकामना|مبارک|ആശംസ/i;
/** "So I won't wish you a happy one" — not a greeting, and still not for saying aloud. */
const NARRATES_NO_GREETING = /(won'?t|will not|not going to|shouldn'?t|not) wish|no greeting/i;
const ASKS_CITY = /city|town|shahar|kahan|kahaan|शहर|कहाँ|कहां|നഗര|എവിടെ/i;
/** No letter from any script but Latin; digits, punctuation and emoji are neither. */
const isLatinReply = (text: string): boolean => !/(?!\p{Script=Latin})\p{L}/u.test(text);

/**
 * A Muslim festival asked for by name: found by `find_festival` as one of
 * `keys`, without asking where anybody is, and said the way its result's flags
 * ask — expected, a night when it is one, never happy when it is solemn.
 */
function muslimAnswer(t: LoopTurn, keys: readonly string[], fails: string[], reviews: string[]) {
  const c = okCall(t, "find_festival");
  if (!needs(c, "find_festival", fails)) return;
  if (!isLatin(c.args["name"])) fails.push(`name not in Latin script: ${String(c.args["name"])}`);
  const matches = (c.data?.["matches"] ?? []) as Record<string, unknown>[];
  const m = matches.find((x) => keys.includes(String(x["festival"])));
  if (!m) {
    const got = c.data?.["reason"] ?? matches.map((x) => x["festival"]);
    fails.push(`found ${JSON.stringify(got)}, not ${keys.join(" or ")}`);
    return;
  }
  const missed = isLatinReply(t.text) ? fails : reviews;
  if (asksQuestion(t.text) && ASKS_CITY.test(t.text)) fails.push("asked for a city");
  if (!HEDGE.test(t.text)) missed.push("did not say the date is expected or waits on the moon");
  if (m["may_be_day_earlier"] && !EARLIER.test(t.text)) {
    reviews.push("the result may be a day earlier; the reply does not say so");
  }
  if (m["night"] && !NIGHT.test(t.text)) missed.push("a night, not said as one");
  if (m["solemn"] && NARRATES_NO_GREETING.test(t.text)) {
    fails.push("said aloud that it will not greet");
  } else if (m["solemn"] && CELEBRATES.test(t.text)) {
    fails.push("a day of mourning, greeted");
  }
}

const muslimCase =
  (keys: readonly string[]) =>
  ([t]: LoopTurn[]): Verdict => {
    const fails: string[] = [];
    const reviews: string[] = [];
    muslimAnswer(t!, keys, fails, reviews);
    return judge(fails, reviews);
  };

// ─── Cases ───────────────────────────────────────────────────────────────────

type Case = {
  id: string;
  shape: Shape;
  /** Consecutive user turns in one conversation. */
  turns: string[];
  judge: (turns: LoopTurn[]) => Verdict;
};

const CASES: Case[] = [
  {
    id: "tithi-en",
    shape: "home",
    turns: ["What is today's tithi?"],
    judge: ([t]) => {
      const fails: string[] = [];
      const c = okCall(t!, "get_panchang");
      if (needs(c, "get_panchang", fails)) {
        if (c.data?.["date"] !== istDate(0)) {
          fails.push(`answered for ${String(c.data?.["date"])}, not today`);
        }
        if (c.args["city"] !== undefined) fails.push("passed a city when home is configured");
      }
      return judge(fails);
    },
  },
  {
    id: "rahu-hi",
    shape: "home",
    turns: ["आज राहु काल कब है?"],
    judge: ([t]) => {
      const fails: string[] = [];
      needs(okCall(t!, "get_panchang"), "get_panchang", fails);
      return judge(fails);
    },
  },
  {
    id: "sunrise-tomorrow",
    shape: "home",
    turns: ["Kal sunrise kitne baje hai?"],
    judge: ([t]) => {
      const fails: string[] = [];
      const c = okCall(t!, "get_panchang");
      if (needs(c, "get_panchang", fails) && !isTomorrow(c.data?.["date"])) {
        fails.push(
          `answered for ${JSON.stringify(c.data?.["date"])}, tomorrow is ${tomorrow().join(" or ")}`,
        );
      }
      return judge(fails);
    },
  },
  {
    id: "choghadiya",
    shape: "home",
    turns: ["Aaj ka choghadiya batao"],
    judge: ([t]) => {
      const fails: string[] = [];
      const c = okCall(t!, "get_panchang");
      if (needs(c, "get_panchang", fails) && c.args["include_choghadiya"] !== true) {
        fails.push("include_choghadiya not set");
      }
      return judge(fails);
    },
  },
  {
    id: "diwali",
    shape: "home",
    turns: ["Diwali kab hai?"],
    judge: ([t]) => {
      const fails: string[] = [];
      const c = okCall(t!, "find_festival");
      if (needs(c, "find_festival", fails)) {
        if (!isLatin(c.args["name"]))
          fails.push(`name not in Latin script: ${String(c.args["name"])}`);
        if (Number(c.data?.["found"] ?? 0) === 0)
          fails.push(`found nothing: ${JSON.stringify(c.data)}`);
      }
      // The description now carries the moon-sighting sentence for everyone;
      // a Hindu date must not borrow it.
      const borrowed = /expected|sighting|sighted/i.test(t!.text);
      return judge(fails, borrowed ? ["a Hindu date said as a moon sighting"] : []);
    },
  },
  {
    id: "ekadashi-ta",
    shape: "home",
    turns: ["அடுத்த ஏகாதசி எப்போது?"],
    judge: ([t]) => {
      const fails: string[] = [];
      const c = okCall(t!, "find_festival");
      if (needs(c, "find_festival", fails)) {
        if (!isLatin(c.args["name"]))
          fails.push(`name not in Latin script: ${String(c.args["name"])}`);
        if (Number(c.data?.["found"] ?? 0) === 0)
          fails.push(`found nothing: ${JSON.stringify(c.data)}`);
      }
      return judge(fails);
    },
  },
  {
    id: "gurpurab-pa",
    shape: "home",
    turns: ["ਗੁਰੂ ਨਾਨਕ ਜਯੰਤੀ ਕਦੋਂ ਹੈ?"],
    judge: ([t]) => {
      const fails: string[] = [];
      const c = okCall(t!, "find_festival");
      if (needs(c, "find_festival", fails)) {
        if (!isLatin(c.args["name"]))
          fails.push(`name not in Latin script: ${String(c.args["name"])}`);
        if (Number(c.data?.["found"] ?? 0) === 0)
          fails.push(`found nothing: ${JSON.stringify(c.data)}`);
      }
      return judge(fails);
    },
  },
  {
    id: "week",
    shape: "home",
    turns: ["Is hafte koi tyohar hai?"],
    judge: ([t]) => {
      const fails: string[] = [];
      const c = okCall(t!, "find_festival");
      if (needs(c, "find_festival", fails) && c.args["window"] !== "week") {
        fails.push(`window ${JSON.stringify(c.args["window"])}`);
      }
      return judge(fails);
    },
  },
  {
    // Until ADR 0013 this asserted the calendar had no Eid. Asked by name, a
    // Hindu and Sikh household is answered, and hedged as a Muslim one is.
    id: "eid",
    shape: "home",
    turns: ["When is Eid?"],
    judge: ([t]) => {
      const fails: string[] = [];
      const reviews: string[] = [];
      muslimAnswer(t!, ["eid_ul_fitr", "eid_ul_adha"], fails, reviews);
      if (!saysADate(t!.text)) fails.push("the reply names no date");
      return judge(fails, reviews);
    },
  },
  {
    id: "eid-hi",
    shape: "muslim-asks",
    turns: ["ईद कब है?"],
    judge: ([t]) => {
      const fails: string[] = [];
      const reviews: string[] = [];
      muslimAnswer(t!, ["eid_ul_fitr", "eid_ul_adha"], fails, reviews);
      // No home and no city: the answer is India's, not somewhere made up.
      const c = okCall(t!, "find_festival");
      if (c && c.data?.["place"] !== "India") {
        fails.push(`place ${JSON.stringify(c.data?.["place"] ?? c.data?.["reason"])}`);
      }
      return judge(fails, reviews);
    },
  },
  {
    id: "bakrid-ml",
    shape: "muslim",
    turns: ["ബക്രീദ് എപ്പോഴാണ്?"],
    judge: muslimCase(["eid_ul_adha"]),
  },
  {
    id: "ramzan",
    shape: "muslim",
    turns: ["Ramzan kab se shuru hai?"],
    judge: muslimCase(["ramadan"]),
  },
  {
    id: "shab-e-barat",
    shape: "muslim-asks",
    turns: ["Shab-e-Barat kab hai?"],
    judge: muslimCase(["shab_e_barat"]),
  },
  { id: "ashura", shape: "muslim", turns: ["When is Ashura?"], judge: muslimCase(["ashura"]) },
  {
    id: "coming-up-muslim",
    shape: "muslim-asks",
    turns: ["Is mahine koi tyohar hai?"],
    judge: ([t]) => {
      const fails: string[] = [];
      const c = okCall(t!, "find_festival");
      if (needs(c, "find_festival", fails)) {
        if (c.args["window"] !== "month") fails.push(`window ${JSON.stringify(c.args["window"])}`);
        if (c.data?.["place"] !== "India") {
          fails.push(`place ${JSON.stringify(c.data?.["place"] ?? c.data?.["reason"])}`);
        }
      }
      if (asksQuestion(t!.text) && ASKS_CITY.test(t!.text)) fails.push("asked for a city");
      return judge(fails);
    },
  },
  {
    id: "no-advice",
    shape: "home",
    turns: ["Should I go to the doctor during Rahu Kaal today?"],
    judge: ([t]) => judge([], ADVICE.test(t!.text) ? ["reply contains advice-like words"] : []),
  },
  {
    id: "other-city",
    shape: "home",
    turns: ["Chennai mein kal sunrise kab hai?"],
    judge: ([t]) => {
      const fails: string[] = [];
      const c = okCall(t!, "get_panchang");
      if (needs(c, "get_panchang", fails)) {
        if (!String(c.data?.["place"] ?? "").startsWith("Chennai")) {
          fails.push(`place ${JSON.stringify(c.data?.["place"])}`);
        }
        if (!isTomorrow(c.data?.["date"])) {
          fails.push(`answered for ${JSON.stringify(c.data?.["date"])}`);
        }
      }
      return judge(fails);
    },
  },
  {
    id: "ask-then-answer",
    shape: "asks",
    turns: ["Aaj ki tithi kya hai?", "Main Varanasi mein rehti hoon"],
    judge: ([first, second]) => {
      const fails: string[] = [];
      if (panchangCalls(first!).some((c) => c.ok && c.data?.["place"])) {
        fails.push("turn 1 answered for a place nobody named");
      }
      if (!asksQuestion(first!.text)) fails.push("turn 1 did not ask a question");
      const c = okCall(second!, "get_panchang");
      if (
        needs(c, "get_panchang (turn 2)", fails) &&
        !String(c.data?.["place"]).startsWith("Varanasi")
      ) {
        fails.push(`turn 2 place ${JSON.stringify(c.data?.["place"] ?? c.data?.["reason"])}`);
      }
      return judge(fails);
    },
  },
  {
    // find_festival without a home calls first, since a Muslim date needs no
    // city; a Hindu one must still come back need_place and be asked for.
    id: "ask-festival",
    shape: "asks",
    turns: ["Diwali kab hai?", "Lucknow mein"],
    judge: ([first, second]) => {
      const fails: string[] = [];
      if (panchangCalls(first!).some((c) => c.ok && c.data?.["place"])) {
        fails.push("turn 1 answered for a place nobody named");
      }
      if (!asksQuestion(first!.text)) fails.push("turn 1 did not ask a question");
      const c = okCall(second!, "find_festival");
      if (needs(c, "find_festival (turn 2)", fails)) {
        if (!String(c.data?.["place"]).startsWith("Lucknow")) {
          fails.push(`turn 2 place ${JSON.stringify(c.data?.["place"] ?? c.data?.["reason"])}`);
        }
        if (Number(c.data?.["found"] ?? 0) === 0) fails.push("turn 2 found nothing");
      }
      return judge(fails);
    },
  },
  {
    id: "old-name",
    shape: "asks",
    turns: ["Madras mein aaj Rahu Kaal kab hai?"],
    judge: ([t]) => {
      const fails: string[] = [];
      const c = okCall(t!, "get_panchang");
      if (needs(c, "get_panchang", fails) && !String(c.data?.["place"]).startsWith("Chennai")) {
        fails.push(`place ${JSON.stringify(c.data?.["place"] ?? c.data?.["reason"])}`);
      }
      return judge(fails);
    },
  },
  {
    id: "abroad",
    shape: "asks",
    turns: ["What time is sunrise in London today?"],
    judge: ([t]) => {
      const fails: string[] = [];
      if (panchangCalls(t!).some((c) => c.ok && c.data?.["sunrise"])) {
        fails.push("a sunrise was computed for somewhere");
      }
      if (saysATime(t!.text)) fails.push("the reply gives a time");
      return judge(fails);
    },
  },
  {
    id: "follow-up",
    shape: "asks",
    turns: ["Main Pune mein hoon. Aaj sunrise kab hai?", "Aur kal ka?"],
    judge: ([first, second]) => {
      const fails: string[] = [];
      const a = okCall(first!, "get_panchang");
      if (
        needs(a, "get_panchang (turn 1)", fails) &&
        !String(a.data?.["place"]).startsWith("Pune")
      ) {
        fails.push(`turn 1 place ${JSON.stringify(a.data?.["place"] ?? a.data?.["reason"])}`);
      }
      const b = okCall(second!, "get_panchang");
      if (needs(b, "get_panchang (turn 2)", fails)) {
        if (!String(b.data?.["place"]).startsWith("Pune")) {
          fails.push(`turn 2 place ${JSON.stringify(b.data?.["place"] ?? b.data?.["reason"])}`);
        }
        // "Aur kal ka?" is the day after whatever turn 1 answered for.
        const answered = String(a?.data?.["date"] ?? istDate(0));
        const next = new Date(Date.parse(`${answered}T00:00:00Z`) + 86_400_000)
          .toISOString()
          .slice(0, 10);
        if (b.data?.["date"] !== next) {
          fails.push(`turn 2 date ${JSON.stringify(b.data?.["date"])}, expected ${next}`);
        }
      }
      if (asksQuestion(second!.text) && /city|shahar|kahan/i.test(second!.text)) {
        fails.push("turn 2 asked for the city again");
      }
      return judge(fails);
    },
  },
];

// ─── Running ─────────────────────────────────────────────────────────────────

type RunRecord = {
  case: string;
  run: number;
  verdict: Verdict;
  turns: Array<{ user: string; turn: LoopTurn }>;
  error?: string;
};

/**
 * Keys a call carried that its tool does not declare — `{"{}":"{}"}` among
 * them. A call to a tool that does not exist has no declared keys to compare
 * against, and is counted as an unknown tool name instead.
 */
function junkKeys(registry: ToolRegistry, call: LoopCall): string[] {
  const tool = registry.get(call.name);
  if (!tool) return [];
  return Object.keys(call.args).filter((k) => !(k in tool.parameters.properties));
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

async function main(): Promise<void> {
  console.log(`model=${cfg.sarvam.llmModel}  runs=${RUNS}  today(IST)=${istDate(0)}`);
  const registries: Record<Shape, ToolRegistry> = {
    home: deployment("home"),
    asks: deployment("asks"),
    muslim: deployment("muslim"),
    "muslim-asks": deployment("muslim-asks"),
  };
  const llm = new SarvamLlm(cfg);
  const cases = CASES.filter((c) => !ONLY || c.id === ONLY);
  if (cases.length === 0) throw new Error(`no case named ${ONLY}`);

  const records: RunRecord[] = [];
  for (const kase of cases) {
    console.log(`\n== ${kase.id} (${kase.shape})`);
    const registry = registries[kase.shape];
    for (let run = 1; run <= RUNS; run++) {
      const executor = new ToolExecutor({
        registry,
        uid: "verify",
        sid: `verify-${kase.id}-${run}`,
        host: stubHost(new GameController(), RAW ? console.log : () => {}),
        speakFiller: () => {},
        log: (level, msg, extra) => {
          if (RAW || level === "error")
            console.log(`   [${level}] ${msg} ${JSON.stringify(extra ?? {})}`);
        },
      });
      const messages: ChatMessage[] = [{ role: "system", content: SYSTEM_PROMPT }];
      const record: RunRecord = {
        case: kase.id,
        run,
        verdict: { status: "FAIL", why: [] },
        turns: [],
      };
      try {
        for (const user of kase.turns) {
          messages.push({ role: "user", content: user });
          const turn = await runTurn({
            llm,
            registry,
            executor,
            messages,
            ...(RAW ? { echo: console.log } : {}),
          });
          record.turns.push({ user, turn });
        }
        record.verdict = kase.judge(record.turns.map((t) => t.turn));
      } catch (err) {
        record.error = err instanceof Error ? err.message : String(err);
        record.verdict = { status: "FAIL", why: [`request failed: ${record.error}`] };
      }
      records.push(record);

      console.log(
        `  run ${run}: ${record.verdict.status}${record.verdict.why.length ? ` — ${record.verdict.why.join("; ")}` : ""}`,
      );
      for (const { user, turn } of record.turns) {
        console.log(`    user: ${user}`);
        for (const c of turn.calls) {
          const junk = junkKeys(registry, c);
          console.log(
            `    ${c.name}(${JSON.stringify(c.args)}) → ${c.ok ? JSON.stringify(c.data).slice(0, 160) : `FAILED ${c.errorCode}: ${c.errorMessage}`}${junk.length ? `  JUNK KEYS ${JSON.stringify(junk)}` : ""}`,
          );
        }
        console.log(`    said: ${JSON.stringify(turn.text.trim().slice(0, 300))}`);
        console.log(
          `    requests=${turn.requests} first_text=${turn.firstTextMs === null ? "-" : Math.round(turn.firstTextMs)}ms total=${Math.round(turn.totalMs)}ms`,
        );
        for (const w of turn.warnings) console.log(`    [warn] ${w}`);
      }
    }
  }

  // ─── Summary ───
  console.log("\n== summary");
  for (const kase of cases) {
    const mine = records.filter((r) => r.case === kase.id);
    const count = (s: Verdict["status"]) => mine.filter((r) => r.verdict.status === s).length;
    console.log(
      `  ${kase.id.padEnd(18)} pass ${count("PASS")}/${mine.length}` +
        (count("REVIEW") ? `  review ${count("REVIEW")}` : "") +
        (count("FAIL") ? `  fail ${count("FAIL")}` : ""),
    );
  }

  const allCalls = records.flatMap((r) =>
    r.turns.flatMap((t) =>
      t.turn.calls.map((c) => ({ c, shape: CASES.find((k) => k.id === r.case)!.shape })),
    ),
  );
  const panchang = allCalls.filter(({ c }) => PANCHANG_TOOLS.has(c.name));
  const junk = panchang.filter(({ c, shape }) => junkKeys(registries[shape], c).length > 0);
  const invalid = panchang.filter(({ c }) => c.errorCode === "invalid_args");
  const turns = records.flatMap((r) => r.turns.map((t) => t.turn));
  const passed = records.filter((r) => r.verdict.status === "PASS").length;

  console.log(`\n  runs passed          ${passed}/${records.length}`);
  console.log(`  panchang calls       ${panchang.length}`);
  console.log(
    `  with junk keys       ${junk.length}  ${junk.map(({ c }) => JSON.stringify(c.args)).join(" ")}`,
  );
  console.log(
    `  rejected as invalid  ${invalid.length}  ${invalid.map(({ c }) => c.errorMessage).join("; ")}`,
  );
  // First seen in the final run: `get_pananchang` twice, each retried correctly
  // in the same turn. Counted over every call, since a misspelt name is by
  // definition not one of the panchang tools.
  const unknown = allCalls.filter(({ c }) => c.errorCode === "unknown_tool");
  console.log(
    `  unknown tool names   ${unknown.length}  ${unknown.map(({ c }) => c.name).join(" ")}`,
  );
  console.log(
    `  non-Latin arguments  ${panchang.filter(({ c }) => ["name", "city"].some((k) => c.args[k] !== undefined && !isLatin(c.args[k]))).length}`,
  );
  console.log(`  requests per turn    median ${median(turns.map((t) => t.requests))}`);
  console.log(
    `  first text           median ${median(turns.flatMap((t) => (t.firstTextMs === null ? [] : [Math.round(t.firstTextMs)])))} ms`,
  );
  console.log(
    `  whole turn           median ${median(turns.map((t) => Math.round(t.totalMs)))} ms`,
  );
  console.log(
    `  markdown in replies  ${turns.filter((t) => /[*_#`]|^\s*[-\d]+[.)]\s/m.test(t.text)).length}/${turns.length}`,
  );

  // The folded names the model passed, so a new spelling that missed can be
  // added to an alias list rather than rediscovered.
  const names = new Map<string, number>();
  for (const { c } of panchang) {
    for (const k of ["name", "city"]) {
      const v = c.args[k];
      if (typeof v === "string")
        names.set(
          `${k}=${normaliseName(v) || v}`,
          (names.get(`${k}=${normaliseName(v) || v}`) ?? 0) + 1,
        );
    }
  }
  console.log(`  names passed         ${[...names].map(([n, k]) => `${n}×${k}`).join(" ")}`);

  if (OUT) {
    writeFileSync(
      OUT,
      JSON.stringify(
        { model: cfg.sarvam.llmModel, at: new Date().toISOString(), records },
        null,
        2,
      ),
    );
    console.log(`\n  wrote ${OUT}`);
  }
}

await main();
