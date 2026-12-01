/**
 * The 🔊 on a photo reply, end to end through the chat handler: a photo is
 * answered with a signature, and the signature is what gets it read aloud.
 *
 * The property with a victim is the refusal. An endpoint that read out any
 * text it was sent would be an unauthenticated relay to a paid voice that
 * sounds like the companion; "refuses text it did not write" is that test.
 *
 * A real HTTP server on a loopback port, a fake model and a scripted voice:
 * nothing leaves the machine.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import { after, describe, it } from "node:test";

import { loadConfig, type Config } from "@sp-i/shared/config/env.ts";
import type { GroqMessage } from "@sp-i/ai/providers/groq-llm.ts";
import type { StreamChunk } from "@sp-i/ai/providers/llm-client.ts";
import { VISION_EXTRACTOR_SYSTEM_PROMPT } from "../src/composition/chat-photo.ts";
import type { TtsClient, TtsEvents, TtsOptions } from "@sp-i/ai/providers/tts-client.ts";
import type { MemWriteStream } from "@sp-i/ai/memory/stream.ts";
import { MemorySessionStore } from "@sp-i/ai/store/memory-store.ts";
import { InMemoryRecentExchanges } from "@sp-i/ai/store/recent-exchanges.ts";
import { createRouter } from "../src/transport/http.ts";
import { buildChatHandler, type ChatLlm } from "../src/composition/chat.ts";
import { readingChunks, SpeechTokens } from "../src/composition/chat-speech.ts";
import { trustedDeviceAuth } from "../src/composition/device-auth.ts";

const NOW = new Date("2026-09-28T10:00:00Z");
const PHOTO = "data:image/png;base64,iVBORw0KGgo=";
const LABEL = "It is a strip of Dolo 650. The expiry reads 08/2027. Please check that on the pack.";

function config(): Config {
  const saved = process.env;
  try {
    process.env = {
      SARVAM_API_KEY: "test-key-never-used-no-sockets-are-opened",
      GROQ_ENABLED: "true",
      GROQ_API_KEY: "test-key-never-used",
    };
    return loadConfig();
  } finally {
    process.env = saved;
  }
}

/**
 * What the voice does once asked:
 *   speak    reads every chunk and says it is done
 *   reopen   opens twice, as SarvamTts does after a drop, then speaks
 *   refuse   never opens
 *   drop     reads the first chunk, then the socket closes
 *   trickle  reads the first chunk, then nothing, ever
 *   hang     opens, and never says a word
 */
type Script = "speak" | "reopen" | "refuse" | "drop" | "trickle" | "hang";

/** Two bytes a character: enough to count, and to tell chunks apart. */
const pcmFor = (text: string) => Buffer.alloc(text.length * 2, 7);

class ScriptedTts extends EventEmitter<TtsEvents> implements TtsClient {
  readonly spoken: string[] = [];
  readonly opts: TtsOptions;
  readonly script: Script;
  closes = 0;
  constructor(opts: TtsOptions, script: Script) {
    super();
    this.opts = opts;
    this.script = script;
  }
  connect(): void {
    setImmediate(() => {
      if (this.script === "refuse") {
        this.emit("error", new Error("connect ECONNREFUSED"));
        return;
      }
      this.emit("open");
      if (this.script === "reopen") this.emit("open");
    });
  }
  speak(text: string): void {
    this.spoken.push(text);
  }
  flush(): void {
    setImmediate(() => {
      if (this.closes > 0) return;
      if (this.script === "speak" || this.script === "reopen") {
        for (const t of this.spoken) this.emit("audio", pcmFor(t));
        this.emit("done");
      } else if (this.script === "drop") {
        this.emit("audio", pcmFor(this.spoken[0]!));
        this.emit("close", { code: 1006, reason: "" });
      } else if (this.script === "trickle") {
        this.emit("audio", pcmFor(this.spoken[0]!));
      }
    });
  }
  reconfigure(): void {}
  clearQueue(): void {}
  close(): void {
    this.closes += 1;
  }
}

/** A photo is read first, then answered: this reads every photo as a carton, and says `reply`. */
class FixedLlm implements ChatLlm {
  reply = LABEL;
  async *stream(messages: GroqMessage[]): AsyncGenerator<StreamChunk> {
    if (messages[0]?.content === VISION_EXTRACTOR_SYSTEM_PROMPT) {
      yield {
        type: "text",
        text: JSON.stringify({
          category: "medicine_or_health",
          visual_notes: "A carton.",
          printed_text: "DOLO-650",
          safety_flags: [],
          needs_closer_photo: false,
        }),
      };
      return;
    }
    yield { type: "text", text: this.reply };
  }
}

type Harness = {
  cfg: Config;
  llm: FixedLlm;
  voices: ScriptedTts[];
  base: string;
  chat(body: Record<string, unknown>): Promise<Record<string, unknown>>;
  speak(body: Record<string, unknown>, signal?: AbortSignal): Promise<Response>;
};

const servers: Server[] = [];
after(() => {
  for (const s of servers) s.close();
});

async function harness(script: Script = "speak", speakDeadlineMs = 10_000): Promise<Harness> {
  const cfg = config();
  const llm = new FixedLlm();
  const voices: ScriptedTts[] = [];
  const memStream: MemWriteStream = {
    append: async () => {},
    read: async () => [],
    ack: async () => {},
    pendingCount: async () => 0,
    close: async () => {},
  };
  const handler = buildChatHandler(cfg, () => {}, {
    deviceAuth: trustedDeviceAuth(),
    store: new MemorySessionStore(),
    memStream,
    recent: new InMemoryRecentExchanges(),
    llm,
    now: () => NOW,
    makeTts: (_cfg, opts) => {
      const v = new ScriptedTts(opts, script);
      voices.push(v);
      return v;
    },
    speakDeadlineMs,
  });

  // Mounted the way server.ts mounts it: chat is two routes on the router now.
  const router = createRouter({ cors: "*", log: () => {} });
  router.mount(handler.routes);
  const server = createServer((req, res) => void router.handle(req, res));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const address = server.address();
  const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

  const post = (path: string, body: Record<string, unknown>, signal?: AbortSignal) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });

  return {
    cfg,
    llm,
    voices,
    base,
    async chat(body) {
      return (await (await post("/api/chat/text", body)).json()) as Record<string, unknown>;
    },
    speak: (body, signal) => post("/api/chat/speak", body, signal),
  };
}

/** A photo's reply, and the signature that came with it. */
async function photoReply(h: Harness): Promise<{ text: string; token: string }> {
  const body = await h.chat({ message: "", image: PHOTO });
  assert.equal(typeof body["speak"], "string", "a photo's reply came with no signature");
  return { text: body["reply"] as string, token: body["speak"] as string };
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
}

describe("SpeechTokens", () => {
  const later = (ms: number) => new Date(NOW.getTime() + ms);

  it("verifies a reply it signed, until the signature expires", () => {
    const tokens = new SpeechTokens(60_000);
    const token = tokens.issue(LABEL, NOW);
    assert.equal(tokens.verify(LABEL, token, NOW), true);
    assert.equal(tokens.verify(LABEL, token, later(60_000)), true);
    assert.equal(tokens.verify(LABEL, token, later(60_001)), false);
  });

  it("refuses a reply that was changed, or a signature that was", () => {
    const tokens = new SpeechTokens(60_000);
    const token = tokens.issue(LABEL, NOW);
    assert.equal(tokens.verify(`${LABEL} Take two a day.`, token, NOW), false);
    assert.equal(tokens.verify(LABEL, `${token.slice(0, -2)}xx`, NOW), false);
    // A later expiry spliced onto the old signature buys nothing.
    const [, sig] = token.split(".");
    assert.equal(tokens.verify(LABEL, `${NOW.getTime() + 999_999_999}.${sig}`, NOW), false);
  });

  it("refuses what another process signed — a restart ends every reply", () => {
    const before = new SpeechTokens(60_000).issue(LABEL, NOW);
    assert.equal(new SpeechTokens(60_000).verify(LABEL, before, NOW), false);
  });

  it("refuses a malformed token without throwing", () => {
    const tokens = new SpeechTokens(60_000);
    for (const bad of ["", "abc", "123", ".sig", "12.", "-5.abc", "1e9.abc", "9".repeat(40)]) {
      assert.equal(tokens.verify(LABEL, bad, NOW), false, bad);
    }
  });
});

describe("readingChunks", () => {
  it("sends a sentence a message", () => {
    assert.deepEqual(readingChunks(LABEL), [
      "It is a strip of Dolo 650.",
      "The expiry reads 08/2027.",
      "Please check that on the pack.",
    ]);
    assert.deepEqual(readingChunks("यह पट्टी है। इसे जाँचें।"), ["यह पट्टी है।", "इसे जाँचें।"]);
  });

  it("never cuts a strength, a date or an abbreviation at its stop", () => {
    assert.deepEqual(readingChunks("Metformin 2.5 mg, EXP.08/2027, B.No. MT24519"), [
      "Metformin 2.5 mg, EXP.08/2027, B.No.",
      "MT24519",
    ]);
    assert.deepEqual(readingChunks("Each tablet: 2.5 mg."), ["Each tablet: 2.5 mg."]);
  });

  it("keeps every message under the voice's limit, at a space where there is one", () => {
    const long = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
    const chunks = readingChunks(long, 480);
    assert.ok(chunks.length > 1);
    for (const c of chunks) assert.ok(c.length <= 480, `${c.length} chars`);
    assert.equal(chunks.join(" "), long, "words were lost or split");

    const unbroken = "x".repeat(1000);
    assert.deepEqual(
      readingChunks(unbroken, 480).map((c) => c.length),
      [480, 480, 40],
    );
  });
});

describe("reading a photo's reply aloud", () => {
  it("signs a photo's reply, and not a typed one", async () => {
    const h = await harness();
    assert.equal(typeof (await h.chat({ message: "", image: PHOTO }))["speak"], "string");
    assert.equal((await h.chat({ message: "hello" }))["speak"], undefined);
  });

  it("streams the voice's audio for the reply it signed", async () => {
    const h = await harness();
    const { text, token } = await photoReply(h);
    const res = await h.speak({ text, token });

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/octet-stream");
    assert.equal(res.headers.get("x-sample-rate"), String(h.cfg.audio.ttsSampleRate));
    const audio = Buffer.from(await res.arrayBuffer());

    const [voice] = h.voices;
    assert.ok(voice);
    assert.equal(voice.spoken.join(" "), text, "the reply was not read as written");
    assert.ok(voice.spoken.length > 1, "a long reply should reach the voice in clauses");
    assert.equal(
      audio.length,
      voice.spoken.reduce((n, t) => n + pcmFor(t).length, 0),
    );
    assert.equal(voice.opts.speaker, h.cfg.audio.ttsSpeaker, "not the call's voice");
    assert.equal(voice.closes, 1, "the voice's socket was left open");
  });

  it("refuses text it did not write, and never reaches the voice", async () => {
    const h = await harness();
    const { token } = await photoReply(h);
    const res = await h.speak({ text: "Take four of these every hour.", token });

    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as Record<string, unknown>)["error"], "not_speakable");
    assert.equal(h.voices.length, 0);
  });

  it("asks for the text and the token", async () => {
    const h = await harness();
    for (const body of [{}, { text: LABEL }, { token: "1.abc" }, { text: "  ", token: "1.abc" }]) {
      assert.equal((await h.speak(body)).status, 400, JSON.stringify(body));
    }
  });

  it("reads a reply in the voice of the script it is written in", async () => {
    const h = await harness();
    h.llm.reply = "यह DOLO-650 की पट्टी है। इसकी समाप्ति 08/2027 है।";
    const { text, token } = await photoReply(h);
    const res = await h.speak({ text, token });
    await res.arrayBuffer();

    assert.equal(h.voices[0]?.opts.languageCode, "hi-IN");
    assert.equal(res.headers.get("x-language"), "hi-IN");
  });

  it("reads each line once when the voice's socket reopens", async () => {
    const h = await harness("reopen");
    const { text, token } = await photoReply(h);
    await (await h.speak({ text, token })).arrayBuffer();
    assert.equal(h.voices[0]?.spoken.join(" "), text);
  });

  it("says so, with a status, when the voice cannot be reached", async () => {
    const h = await harness("refuse");
    const { text, token } = await photoReply(h);
    const res = await h.speak({ text, token });

    assert.equal(res.status, 502);
    const body = (await res.json()) as Record<string, unknown>;
    assert.match(String(body["message"]), /try again/i);
    assert.equal(h.voices[0]?.closes, 1);
  });

  it("ends a reading the voice dropped, rather than waiting out the deadline", async () => {
    const h = await harness("drop", 60_000);
    const { text, token } = await photoReply(h);
    const started = Date.now();
    const res = await h.speak({ text, token });
    const audio = Buffer.from(await res.arrayBuffer());

    assert.equal(res.status, 200, "audio had already gone out; the status had too");
    assert.ok(audio.length > 0);
    assert.ok(Date.now() - started < 5_000, "waited for the deadline");
  });

  it("gives up on a voice that never speaks", async () => {
    const h = await harness("hang", 50);
    const { text, token } = await photoReply(h);
    const res = await h.speak({ text, token });

    assert.equal(res.status, 504);
    assert.equal(h.voices[0]?.closes, 1);
  });

  it("stops the voice when the phone stops listening", async () => {
    const h = await harness("trickle");
    const { text, token } = await photoReply(h);
    const abort = new AbortController();
    const res = await h.speak({ text, token }, abort.signal);
    const reader = res.body!.getReader();
    const first = await reader.read();
    assert.ok(first.value && first.value.length > 0);

    abort.abort();
    await reader.cancel().catch(() => {});
    await waitFor(() => h.voices[0]?.closes === 1, "the voice to be closed");
  });
});
