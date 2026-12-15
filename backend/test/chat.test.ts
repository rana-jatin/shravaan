/**
 * The typed chat's half of the shared memory.
 *
 * Two properties carry the weight here. The first is the product: what the
 * voice line knows reaches the chat's prompt, and what is typed — or what a
 * photo was described as — goes back where the voice line will find it. The
 * second is the one with a victim: a request that was not ADMITTED as
 * somebody gets the memoryless chat this endpoint always was, and never
 * anyone's memory. The verified-mode test below is that second property.
 *
 * A real HTTP server on a loopback port, as server.test.ts does, and a fake
 * model: nothing leaves the machine.
 */

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import { after, describe, it } from "node:test";

import { loadConfig, type Config } from "@sp-i/shared/config/env.ts";
import type {
  AgentPreferences,
  JsonContext,
  MemWriteEvent,
  Profile,
} from "@sp-i/shared/domain/types.ts";
import {
  GroqRequestError,
  type GroqMessage,
  type GroqStreamOptions,
} from "@sp-i/ai/providers/groq-llm.ts";
import type { StreamChunk } from "@sp-i/ai/providers/llm-client.ts";
import type { DeviceDirectory } from "@sp-i/ai/providers/elderguard.ts";
import type { MemWriteStream } from "@sp-i/ai/memory/stream.ts";
import { MemorySessionStore } from "@sp-i/ai/store/memory-store.ts";
import { InMemoryRecentExchanges } from "@sp-i/ai/store/recent-exchanges.ts";
import { createRouter } from "../src/transport/http.ts";
import { buildChatHandler, EXTRACT_MAX_TOKENS, type ChatLlm } from "../src/composition/chat.ts";
import {
  IMAGE_ONLY_PROMPT,
  VISION_EXTRACTOR_SYSTEM_PROMPT,
} from "../src/composition/chat-photo.ts";
import {
  trustedDeviceAuth,
  verifiedDeviceAuth,
  type DeviceAuth,
} from "../src/composition/device-auth.ts";

const SECRET = "chat-test-secret-at-least-32-characters";
const NOW_S = 1_800_000_000;
const NOW = new Date(NOW_S * 1000);
const THREAD = "3f1c2a9e-thread-one";
const PHOTO = "data:image/png;base64,iVBORw0KGgo=";

function config(env: Record<string, string>): Config {
  const saved = process.env;
  try {
    process.env = {
      SARVAM_API_KEY: "test-key-never-used-no-sockets-are-opened",
      GROQ_ENABLED: "true",
      GROQ_API_KEY: "test-key-never-used",
      ...env,
    };
    return loadConfig();
  } finally {
    process.env = saved;
  }
}

function mint(claims: Record<string, unknown>): string {
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const signed = `${part({ alg: "HS256", typ: "JWT" })}.${part(claims)}`;
  return `${signed}.${createHmac("sha256", SECRET).update(signed).digest("base64url")}`;
}

/** What the vision model reads off a medicine carton, as the record it is asked for. */
const CARTON = {
  category: "medicine_or_health",
  visual_notes: "A white carton of tablets.",
  printed_text: "GLUCONORM-500\nB.No. DL8812\nEXP. 08/2027",
  safety_flags: ["expiry_or_batch"],
  needs_closer_photo: false,
};

/**
 * A model that answers with fixed replies and keeps what it was sent. A photo
 * is TWO calls — the vision model reads it into a record, the text model
 * answers from the record — so this tells them apart by the system prompt and
 * has a fixed answer for each.
 */
class FakeChatLlm implements ChatLlm {
  /** Every call, the reading of a photo included. */
  readonly calls: GroqMessage[][] = [];
  readonly options: GroqStreamOptions[] = [];
  reply = "Hello!";
  /** What the vision model says when asked to read a photo. */
  extraction = JSON.stringify(CARTON);
  /** The next reads answer these instead, one each, before `extraction` is used. */
  readonly readings: string[] = [];
  /** A model that refuses `response_format` this many times, as one that cannot do it would. */
  rejectFormat = 0;
  /** Replaces the whole model: for the one test that needs a read to fail some other way. */
  override: ChatLlm["stream"] | null = null;
  /** Never answers: waits for the handler's deadline, as a stalled Groq would. */
  hang = false;
  async *stream(
    messages: GroqMessage[],
    opts: GroqStreamOptions = {},
  ): AsyncGenerator<StreamChunk> {
    this.calls.push(messages);
    this.options.push(opts);
    if (this.override) {
      yield* this.override(messages, opts);
      return;
    }
    if (this.hang) {
      const signal = opts.signal;
      await new Promise<void>((_, reject) => {
        // A handler that passes no deadline would wait here forever, as a real
        // stalled request did; fail loudly instead of hanging the suite.
        if (!signal) {
          reject(new Error("no deadline was passed to the model call"));
          return;
        }
        signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
      });
    }
    if (messages[0]?.content === VISION_EXTRACTOR_SYSTEM_PROMPT) {
      if (this.rejectFormat > 0 && opts.responseFormat !== undefined) {
        this.rejectFormat--;
        throw new GroqRequestError(400, "response_format is not supported by this model");
      }
      yield { type: "text", text: this.readings.shift() ?? this.extraction };
      return;
    }
    yield { type: "text", text: this.reply };
  }
  /** Calls that read a photo. */
  reads(): GroqMessage[][] {
    return this.calls.filter((c) => c[0]?.content === VISION_EXTRACTOR_SYSTEM_PROMPT);
  }
  /** Calls that wrote a reply — every call but the readings. */
  replies(): GroqMessage[][] {
    return this.calls.filter((c) => c[0]?.content !== VISION_EXTRACTOR_SYSTEM_PROMPT);
  }
  /** The response_format each reading asked for, in order. */
  readFormats(): string[] {
    return this.calls.flatMap((c, i) =>
      c[0]?.content === VISION_EXTRACTOR_SYSTEM_PROMPT
        ? [(this.options[i]?.responseFormat as { type: string } | undefined)?.type ?? "none"]
        : [],
    );
  }
  /** The system message of the most recent REPLY. */
  system(): string {
    const first = this.replies().at(-1)?.[0];
    return typeof first?.content === "string" ? first.content : "";
  }
  /** The user turn of the most recent reply: the question, and what the photo showed. */
  userTurn(): string {
    const last = this.replies().at(-1)?.at(-1)?.content;
    return typeof last === "string" ? last : "";
  }
}

function context(preferences: AgentPreferences = {}): JsonContext {
  return {
    uid: "u1",
    fetched_at: NOW.toISOString(),
    identity: { display_name: "A Person", timezone: "Asia/Kolkata" },
    entitlements: [],
    preferences,
  };
}

const profile: Profile = {
  uid: "u1",
  distilled_at: NOW.toISOString(),
  preferred_language: "ta-IN",
  facts: [{ id: "f1", text: "Her daughter is Priya", salience: 0.9 }],
  recent_episodes: [],
  open_threads: [],
};

type Harness = {
  llm: FakeChatLlm;
  written: MemWriteEvent[];
  recent: InMemoryRecentExchanges;
  store: MemorySessionStore;
  post(
    body: Record<string, unknown>,
    headers?: Record<string, string>,
  ): Promise<{ status: number; body: Record<string, unknown> }>;
  close(): void;
};

const open: Harness[] = [];
after(() => {
  for (const h of open) h.close();
});

async function harness(
  opts: {
    shared?: boolean;
    auth?: DeviceAuth;
    ctx?: JsonContext;
    idleMs?: number;
    deadlineMs?: number;
  } = {},
): Promise<Harness> {
  const cfg = config(opts.shared === false ? {} : { CHAT_SHARED_MEMORY: "true" });
  const llm = new FakeChatLlm();
  const written: MemWriteEvent[] = [];
  const memStream: MemWriteStream = {
    append: async (e) => void written.push(e),
    read: async () => [],
    ack: async () => {},
    pendingCount: async () => 0,
    close: async () => {},
  };
  const store = new MemorySessionStore();
  await store.saveProfile(profile);
  const recent = new InMemoryRecentExchanges();
  const ctx = opts.ctx ?? context();

  const handler = buildChatHandler(cfg, () => {}, {
    deviceAuth: opts.auth ?? trustedDeviceAuth(),
    store,
    memStream,
    recent,
    fetchContext: async (uid) => ({ ...ctx, uid }),
    llm,
    now: () => NOW,
    ...(opts.idleMs === undefined ? {} : { idleMs: opts.idleMs }),
    ...(opts.deadlineMs === undefined ? {} : { deadlineMs: opts.deadlineMs }),
  });

  // Mounted the way server.ts mounts it: chat is two routes on the router now.
  const router = createRouter({ cors: "*", log: () => {} });
  router.mount(handler.routes);
  const server: Server = createServer((req, res) => void router.handle(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  const h: Harness = {
    llm,
    written,
    recent,
    store,
    async post(body, headers = {}) {
      const res = await fetch(`http://127.0.0.1:${port}/api/chat/text`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    },
    close() {
      // Once: the shutdown test closes its own, and `after` sweeps them all.
      if (!server.listening) return;
      handler.close();
      server.close();
    },
  };
  open.push(h);
  return h;
}

/** Writes are fire-and-forget after the reply; give them a tick to land. */
const tick = () => new Promise((r) => setImmediate(r));

describe("chat without an identity", () => {
  it("answers memoryless when the app sends no uid", async () => {
    const h = await harness();
    const res = await h.post({ message: "hi" });

    assert.equal(res.status, 200);
    assert.match(h.llm.system(), /carries no memory of past calls/);
    assert.ok(!h.llm.system().includes("Priya"));
    await tick();
    assert.deepEqual(h.written, []);
  });

  it("answers memoryless when CHAT_SHARED_MEMORY is off, uid or not", async () => {
    const h = await harness({ shared: false });
    await h.post({ message: "hi", uid: "u1", thread: THREAD });

    assert.ok(!h.llm.system().includes("Priya"));
    await tick();
    assert.deepEqual(h.written, []);
    assert.deepEqual(h.recent.list("u1", { excludeSids: [], now: NOW }), []);
  });

  it("never reads a memory merely claimed when device tokens are required", async () => {
    const asked: string[] = [];
    const directory: DeviceDirectory = {
      resolveDevice: async (id) => {
        asked.push(id);
        return { found: true, uid: "u1" };
      },
    };
    const h = await harness({
      auth: verifiedDeviceAuth({ secret: SECRET, directory, now: () => NOW_S }),
    });

    await h.post({ message: "what is my daughter's name?", uid: "u1", thread: THREAD });

    assert.ok(!h.llm.system().includes("Priya"), "a bare uid read somebody's memory");
    assert.deepEqual(asked, [], "a bare uid is not even worth asking about");
    await tick();
    assert.deepEqual(h.written, []);
  });

  it("uses the owner's memory when the body carries the device's token", async () => {
    const directory: DeviceDirectory = { resolveDevice: async () => ({ found: true, uid: "u1" }) };
    const h = await harness({
      auth: verifiedDeviceAuth({ secret: SECRET, directory, now: () => NOW_S }),
    });

    await h.post({
      message: "hi",
      device_token: mint({ sub: "dev-1", type: "device", exp: NOW_S + 60 }),
      uid: "someone-else-entirely",
      thread: THREAD,
    });

    assert.match(h.llm.system(), /Her daughter is Priya/);
    await tick();
    assert.equal(h.written[0]?.uid, "u1", "the token's owner, not the claim");
  });

  it("takes the device token from an Authorization header, as any API would", async () => {
    const directory: DeviceDirectory = { resolveDevice: async () => ({ found: true, uid: "u1" }) };
    const h = await harness({
      auth: verifiedDeviceAuth({ secret: SECRET, directory, now: () => NOW_S }),
    });

    const res = await h.post(
      { message: "hi", thread: THREAD },
      { authorization: `Bearer ${mint({ sub: "dev-1", type: "device", exp: NOW_S + 60 })}` },
    );

    assert.equal(res.body["shared"], true);
    assert.match(h.llm.system(), /Her daughter is Priya/);
  });

  it("believes the header over a token in the body", async () => {
    const asked: string[] = [];
    const directory: DeviceDirectory = {
      resolveDevice: async (id) => {
        asked.push(id);
        return { found: true, uid: "u1" };
      },
    };
    const h = await harness({
      auth: verifiedDeviceAuth({ secret: SECRET, directory, now: () => NOW_S }),
    });

    await h.post(
      {
        message: "hi",
        device_token: mint({ sub: "dev-body", type: "device", exp: NOW_S + 60 }),
        thread: THREAD,
      },
      { authorization: `Bearer ${mint({ sub: "dev-header", type: "device", exp: NOW_S + 60 })}` },
    );

    assert.deepEqual(asked, ["dev-header"]);
  });
});

describe("chat sharing the voice line's memory", () => {
  it("is told what the voice line knows, and what was just said on a call", async () => {
    const h = await harness();
    h.recent.append("u1", {
      sid: "voice-1",
      channel: "voice",
      at: new Date(NOW.getTime() - 5 * 60_000).toISOString(),
      user: "Main Friday ko Chennai ja rahi hoon",
      agent: "Achha, Chennai.",
    });

    await h.post({ message: "where am I going this week?", uid: "u1", thread: THREAD });

    const system = h.llm.system();
    assert.match(system, /one companion and one memory/);
    assert.match(system, /Her daughter is Priya/);
    assert.match(system, /voice call: they said "Main Friday ko Chennai ja rahi hoon"/);
    assert.match(system, /never say whether it is high, low, normal/);
  });

  it("writes each exchange for the distiller and the voice line", async () => {
    const h = await harness();
    h.llm.reply = "Priya sounds lovely.";
    await h.post({ message: "my daughter Priya visited", uid: "u1", thread: THREAD });
    await tick();

    assert.equal(h.written.length, 1);
    const [turn] = h.written;
    assert.equal(turn!.kind, "turn_completed");
    assert.equal(turn!.uid, "u1");
    assert.match(turn!.sid, /^chat:[0-9a-f-]{36}$/, "a sid minted here, not the client's");
    assert.equal(turn!.user_text, "my daughter Priya visited");
    assert.equal(turn!.agent_text, "Priya sounds lovely.");
    assert.equal(turn!.language, undefined, "a guessed language would reseed the voice line");

    const [bridged] = h.recent.list("u1", { excludeSids: [], now: NOW });
    assert.equal(bridged!.channel, "chat");
    assert.equal(bridged!.sid, turn!.sid);
  });

  it("remembers a photo as what the vision model said about it", async () => {
    const h = await harness();
    h.llm.reply = "A strip of Dolo 650 tablets.";
    await h.post({ message: "", image: PHOTO, uid: "u1", thread: THREAD });
    await tick();

    assert.equal(h.written[0]!.user_text, "(sent a photo)");
    assert.equal(h.written[0]!.agent_text, "A strip of Dolo 650 tablets.");
    const [bridged] = h.recent.list("u1", { excludeSids: [], now: NOW });
    assert.equal(bridged!.image, true);
    assert.equal(bridged!.user, "");
    assert.ok(!JSON.stringify(h.written).includes("base64"), "the picture itself was kept");
  });

  it("tells the app when the voice line will know, and only then", async () => {
    // The Voice tab says "you can ask about it out loud" on this flag. Said
    // when it is not true, somebody asks the call about a photo it never saw.
    const shared = await harness();
    const said = await shared.post({ message: "", image: PHOTO, uid: "u1", thread: THREAD });
    assert.equal(said.body["shared"], true);

    const nobody = await harness();
    assert.equal((await nobody.post({ message: "", image: PHOTO })).body["shared"], undefined);

    const off = await harness({ ctx: context({ memory_enabled: false }) });
    const unsaid = await off.post({ message: "", image: PHOTO, uid: "u1", thread: THREAD });
    assert.equal(unsaid.body["shared"], undefined);
    await tick();
    assert.deepEqual(off.written, []);
  });

  it("does not read its own conversation back to itself", async () => {
    const h = await harness();
    await h.post({ message: "first", uid: "u1", thread: THREAD });
    await h.post({ message: "second", uid: "u1", thread: THREAD });

    assert.ok(!h.llm.system().includes("Earlier this hour"));
  });

  it("sees an earlier chat conversation after the screen was reopened", async () => {
    const h = await harness();
    h.llm.reply = "That is paracetamol.";
    await h.post({ message: "what is this tablet?", uid: "u1", thread: THREAD });
    await h.post({ message: "hello again", uid: "u1", thread: "a-new-thread-after-reload" });

    assert.match(h.llm.system(), /typed chat: they said "what is this tablet\?"/);
  });

  it("neither reads nor writes when they switched memory off", async () => {
    const h = await harness({ ctx: context({ memory_enabled: false, preferred_name: "Amma" }) });
    h.recent.append("u1", {
      sid: "voice-1",
      channel: "voice",
      at: NOW.toISOString(),
      user: "said on a call",
      agent: "ok",
    });

    await h.post({ message: "hi", uid: "u1", thread: THREAD });

    const system = h.llm.system();
    assert.match(system, /They ask to be called Amma/, "a chosen name is not memory");
    assert.ok(!system.includes("Priya"));
    assert.ok(!system.includes("said on a call"));
    await tick();
    assert.deepEqual(h.written, []);
    assert.equal(h.recent.list("u1", { excludeSids: [], now: NOW }).length, 1);
  });
});

describe("a chat conversation's end", () => {
  const kinds = (h: Harness) => h.written.map((e) => `${e.kind}:${e.sid}`);

  it("closes the old conversation when the same person starts a new one", async () => {
    const h = await harness();
    await h.post({ message: "one", uid: "u1", thread: THREAD });
    await h.post({ message: "two", uid: "u1", thread: "a-new-thread-after-reload" });
    await tick();

    const [first, closed, second] = h.written;
    assert.equal(first!.kind, "turn_completed");
    assert.equal(closed!.kind, "session_closed");
    assert.equal(closed!.sid, first!.sid);
    assert.equal(closed!.turn_count, 1);
    assert.equal(second!.kind, "turn_completed");
    assert.notEqual(second!.sid, first!.sid);
  });

  it("closes after the idle window, and carries on under a new sid", async () => {
    const h = await harness({ idleMs: 5 });
    await h.post({ message: "one", uid: "u1", thread: THREAD });
    await new Promise((r) => setTimeout(r, 30));
    await h.post({ message: "two", uid: "u1", thread: THREAD });
    await tick();

    const [first, closed, second] = h.written;
    assert.deepEqual(
      [first!.kind, closed!.kind, second!.kind],
      ["turn_completed", "session_closed", "turn_completed"],
    );
    assert.notEqual(second!.sid, first!.sid);
    // Its history still holds the first sid's turn, so neither is "elsewhere".
    assert.ok(!h.llm.system().includes("Earlier this hour"));
  });

  it("closes every open conversation at shutdown", async () => {
    const h = await harness();
    await h.post({ message: "one", uid: "u1", thread: THREAD });
    h.close();
    await tick();

    assert.deepEqual(
      kinds(h).map((k) => k.split(":")[0]),
      ["turn_completed", "session_closed"],
    );
  });
});

describe("a photo, as the models are asked to see it", () => {
  it("is read with the fixed prompt, and the caption never goes with it", async () => {
    const h = await harness();
    await h.post({ message: "is this plant ok?", image: PHOTO });

    assert.equal(h.llm.reads().length, 1);
    const [read] = h.llm.reads();
    assert.equal(read![0]!.content, VISION_EXTRACTOR_SYSTEM_PROMPT);
    const user = read![1]!.content;
    assert.ok(Array.isArray(user));
    assert.deepEqual(
      user.map((p) => p.type),
      ["text", "image_url"],
    );
    assert.ok(
      !JSON.stringify(read).includes("is this plant ok"),
      "a caption can only steer the reading",
    );
  });

  it("asks the vision model for a record in few tokens, and the text model for the reply", async () => {
    const h = await harness();
    await h.post({ message: "", image: PHOTO });

    const [readOpts, replyOpts] = h.llm.options;
    assert.ok(readOpts!.model !== undefined, "the vision model is named");
    assert.equal(readOpts!.maxTokens, EXTRACT_MAX_TOKENS);
    assert.equal(readOpts!.temperature, 0);
    assert.equal((readOpts!.responseFormat as { type: string }).type, "json_schema");
    assert.equal(replyOpts!.model, undefined, "the text model is the default one");
    assert.ok(replyOpts!.responseFormat === undefined);
  });

  it("answers from the record: no picture reaches the model that writes the reply", async () => {
    const h = await harness();
    await h.post({ message: "", image: PHOTO });

    assert.equal(h.llm.replies().length, 1);
    assert.ok(!JSON.stringify(h.llm.replies()[0]).includes("image_url"));
    assert.match(h.llm.userTurn(), /GLUCONORM-500\nB\.No\. DL8812/);
    assert.match(h.llm.system(), /Never say what a medicine is for/);
  });

  it("spends none of those words on a typed message", async () => {
    const h = await harness();
    await h.post({ message: "hello" });

    assert.equal(h.llm.reads().length, 0);
    assert.ok(!h.llm.system().includes("They have sent you a photo"));
  });

  it("asks for plain text on every turn", async () => {
    const h = await harness();
    await h.post({ message: "hello" });

    assert.match(h.llm.system(), /Write plain text only: no markdown/);
  });
});

describe("a photo whose reading does not come back as asked", () => {
  it("steps down to json_object when the schema is refused, and stays there", async () => {
    const h = await harness();
    h.llm.rejectFormat = 1;
    const first = await h.post({ message: "", image: PHOTO });
    assert.equal(first.status, 200);
    await h.post({ message: "", image: PHOTO });

    assert.deepEqual(h.llm.readFormats(), ["json_schema", "json_object", "json_object"]);
  });

  it("does not step down for a 400 that is about something else", async () => {
    const h = await harness();
    h.llm.override = () => {
      throw new GroqRequestError(400, "invalid image");
    };
    const res = await h.post({ message: "", image: PHOTO });
    assert.equal(res.status, 502);
    assert.equal(res.body["error"], "upstream_error");
    assert.equal(h.llm.calls.length, 1, "one try, no ladder");
  });

  it("asks once more when what came back was not the record, then says so", async () => {
    const h = await harness();
    h.llm.readings.push("I'm sorry, I can't help with that.");
    const retried = await h.post({ message: "", image: PHOTO });
    assert.equal(retried.status, 200);
    assert.equal(h.llm.reads().length, 2);

    const h2 = await harness();
    h2.llm.extraction = "still not json";
    const failed = await h2.post({ message: "", image: PHOTO });
    assert.equal(failed.status, 502);
    assert.match(String(failed.body["message"]), /could not read that photo/);
    assert.ok(!/closer/i.test(String(failed.body["message"])), "a format failure is not theirs");
    assert.equal(h2.llm.replies().length, 0, "nothing was answered from nothing");
    assert.equal(h2.llm.reads().length, 2);
  });
});

describe("a photo of somebody's papers", () => {
  // The model got this one wrong — it called an Aadhaar card a bill.
  const AADHAAR = JSON.stringify({
    ...CARTON,
    category: "document_or_bill",
    visual_notes: "A card with a photo and a number.",
    printed_text: "Government of India\nRamesh Kumar\n2345 6789 0123",
    safety_flags: [],
  });

  it("is answered, and nothing read from it is said, kept or remembered", async () => {
    const h = await harness();
    h.llm.extraction = AADHAAR;
    h.llm.reply = "That looks like a private document, so I will not keep any numbers from it.";
    const res = await h.post({ message: "", image: PHOTO, uid: "u1", thread: THREAD });
    await tick();

    assert.equal(res.status, 200);
    assert.ok(!JSON.stringify(h.llm.replies()).includes("2345"), "the number reached the reply");
    assert.ok(!JSON.stringify(h.llm.replies()).includes("Ramesh"));
    assert.match(h.llm.system(), /will not keep or repeat any numbers/);
    assert.deepEqual(h.written, [], "the voice line's memory never heard of it");
    assert.deepEqual(h.recent.list("u1", { excludeSids: [], now: NOW }), []);
    assert.equal(res.body["shared"], undefined);
  });

  it("clears the earlier photo's notes rather than leaving them to be asked about", async () => {
    const h = await harness();
    await h.post({ message: "", image: PHOTO, uid: "u1", thread: THREAD });
    h.llm.extraction = AADHAAR;
    await h.post({ message: "", image: PHOTO, uid: "u1", thread: THREAD });
    await h.post({ message: "and the batch?", uid: "u1", thread: THREAD });

    assert.ok(!h.llm.system().includes("DL8812"));
  });

  it("is told to the reply model as a fixed sentence, not as what the card said", async () => {
    const h = await harness();
    h.llm.extraction = AADHAAR;
    await h.post({ message: "what is this?", image: PHOTO, uid: "u1", thread: THREAD });

    assert.match(h.llm.userTurn(), /Nothing on it was kept/);
  });
});

describe("a reply, as the person sees it", () => {
  it("arrives without markdown, and is remembered the same way", async () => {
    const h = await harness();
    h.llm.reply = "**GLUCONORM-500**\n*   EXP. 08/2027\n*(Note: the rest is blurry.)*";
    const res = await h.post({ message: "", image: PHOTO, uid: "u1", thread: THREAD });
    await tick();

    const clean = "GLUCONORM-500\n• EXP. 08/2027\n(Note: the rest is blurry.)";
    assert.equal(res.body["reply"], clean);
    assert.equal(h.written[0]!.agent_text, clean, "the distiller would learn the asterisks");
    const [bridged] = h.recent.list("u1", { excludeSids: [], now: NOW });
    assert.equal(bridged!.agent, clean, "the voice model would read the asterisks");
  });
});

describe("a reply that does not come", () => {
  it("is given up on at the deadline, with words a person can act on", async () => {
    const h = await harness({ deadlineMs: 20 });
    h.llm.hang = true;
    const res = await h.post({ message: "", image: PHOTO, uid: "u1", thread: THREAD });

    assert.equal(res.status, 504);
    assert.equal(res.body["error"], "timeout");
    assert.match(String(res.body["message"]), /took too long/);
    await tick();
    assert.deepEqual(h.written, [], "an exchange that never happened was remembered");
  });
});

describe("the language a photo is answered in", () => {
  // English with no caption, and the caption's language with one — decided
  // 2026-12-01, and the only thing said about language. A stored choice is NOT
  // used: see IMAGE_ONLY_PROMPT in chat-photo.ts.
  it("is English for a photo with no caption, even for somebody who chose Tamil", async () => {
    const h = await harness({ ctx: context({ preferred_language: "ta-IN" }) });
    await h.post({ message: "", image: PHOTO, uid: "u1", thread: THREAD, locale_hint: "ta-IN" });

    assert.ok(h.llm.userTurn().startsWith(IMAGE_ONLY_PROMPT));
    assert.match(h.llm.system(), /Reply in English\./);
    assert.ok(!/Tamil/.test(h.llm.system()), "the stored language is not a prompt instruction");
  });

  it("is the caption's own language when there is a caption", async () => {
    const h = await harness({ ctx: context({ preferred_language: "ta-IN" }) });
    await h.post({ message: "idhu enna?", image: PHOTO, uid: "u1", thread: THREAD });

    assert.ok(h.llm.userTurn().startsWith("idhu enna?"));
    assert.match(h.llm.system(), /language their question is written in/);
    assert.ok(!/Reply in English/.test(h.llm.system()));
  });
});

describe("the language a typed message is answered in", () => {
  // Seen on the demo site 2026-12-15: a Hindi message after an English
  // greeting was answered in English. The rule mirrors the person and names
  // the script they typed in, never a stored language.
  it("names the script of a message typed in Devanagari", async () => {
    const h = await harness({ ctx: context({ preferred_language: "ta-IN" }) });
    await h.post({ message: "मुझे चक्कर आ रहा है", uid: "u1", thread: THREAD });

    assert.match(h.llm.system(), /language of their latest message, in the same script/);
    assert.match(h.llm.system(), /written in Devanagari script/);
    assert.ok(!/Tamil/.test(h.llm.system()), "the stored language is not a prompt instruction");
  });

  it("mirrors romanised or English text without naming a script", async () => {
    const h = await harness();
    await h.post({ message: "mujhe chakkar aa raha hai", uid: "u1", thread: THREAD });

    assert.match(h.llm.system(), /language of their latest message, in the same script/);
    assert.ok(!/script, so write your whole reply/.test(h.llm.system()));
  });
});

describe("a missed dose or a symptom", () => {
  it("is sent to a doctor or pharmacist, never told to take the medicine", async () => {
    const h = await harness();
    await h.post({ message: "I missed my tablet and feel dizzy", uid: "u1", thread: THREAD });

    assert.match(h.llm.system(), /never tell them to take, skip or double a dose/);
    assert.match(h.llm.system(), /doctor or pharmacist/);
    assert.match(h.llm.system(), /call 108/);
  });
});

describe("a question about a photo sent earlier", () => {
  it("shows the reply, and writes none of what the photo said in print", async () => {
    const h = await harness();
    h.llm.reply = "That is a strip of Gluconorm 500.";
    const res = await h.post({ message: "", image: PHOTO, uid: "u1", thread: THREAD });
    await tick();

    assert.equal(res.body["reply"], "That is a strip of Gluconorm 500.");
    assert.equal(h.written[0]!.agent_text, "That is a strip of Gluconorm 500.");
    assert.ok(!JSON.stringify(h.written).includes("DL8812"), "printed words reached memory");
    const [bridged] = h.recent.list("u1", { excludeSids: [], now: NOW });
    assert.ok(!JSON.stringify(bridged).includes("DL8812"));
  });

  it("is answered from what was read, by the text model, with no picture", async () => {
    const h = await harness();
    await h.post({ message: "", image: PHOTO, uid: "u1", thread: THREAD });
    h.llm.reply = "The batch is DL8812.";
    await h.post({ message: "what is the batch number?", uid: "u1", thread: THREAD });

    assert.equal(h.llm.reads().length, 1, "no second reading for a follow-up");
    assert.match(h.llm.system(), /as it was read then:/);
    assert.match(h.llm.system(), /GLUCONORM-500\nB\.No\. DL8812/);
    assert.match(
      h.llm.system(),
      /END your reply with one short sentence asking them to check it on the pack/,
    );
    assert.ok(!h.llm.system().includes("They have sent you a photo"), "not a photo turn");
  });

  it("keeps the rules of the first answer for 'is that normal?'", async () => {
    const h = await harness();
    h.llm.extraction = JSON.stringify({
      ...CARTON,
      visual_notes: "A blood pressure monitor.",
      printed_text: "SYS 128\nDIA 82\nPULSE 71",
      safety_flags: ["medical_reading"],
    });
    await h.post({ message: "", image: PHOTO, uid: "u1", thread: THREAD });
    await h.post({ message: "is that normal?", uid: "u1", thread: THREAD });

    assert.match(h.llm.system(), /never call it high, low, normal, better or worse/);
  });

  it("works for somebody the server does not know, within their own conversation", async () => {
    const h = await harness({ shared: false });
    await h.post({ message: "", image: PHOTO, thread: THREAD });
    await h.post({ message: "batch?", thread: THREAD });

    assert.match(h.llm.system(), /B\.No\. DL8812/);
  });

  it("never reaches another conversation", async () => {
    const h = await harness();
    await h.post({ message: "", image: PHOTO, uid: "u1", thread: THREAD });
    await h.post({ message: "batch?", uid: "u1", thread: "a-different-thread-id" });

    assert.ok(!h.llm.system().includes("DL8812"));
  });

  it("keeps nothing for somebody who switched memory off", async () => {
    const h = await harness({ ctx: context({ memory_enabled: false }) });
    h.llm.reply = "That is a strip of Gluconorm 500.";
    const res = await h.post({ message: "", image: PHOTO, uid: "u1", thread: THREAD });
    await h.post({ message: "batch?", uid: "u1", thread: THREAD });

    assert.equal(res.body["reply"], "That is a strip of Gluconorm 500.");
    assert.ok(!h.llm.system().includes("DL8812"));
  });
});
