/**
 * The typed chat on both transports, against a fake fetch and a fake socket.
 * What matters most is that a failure is the same kind of failure on either,
 * because the app decides whether to offer "try again" from `retryable`.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ChatApiError, chatRequestFields, sendChatMessage, type ChatConfig } from "../src/chat.ts";
import { CHAT_ERROR_STATUS, ChatSocket } from "../src/chat-socket.ts";
import { settle, sockets } from "./fakes.ts";

function config(over: Partial<ChatConfig> = {}): ChatConfig {
  return { httpBase: "http://server", wsBase: "ws://server", uid: () => "u-test", ...over };
}

/** A fetch that answers once, with `status` and `body`, and records the request. */
function answering(status: number, body: string) {
  const asked: { url: string; body: unknown }[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    asked.push({ url: String(url), body: JSON.parse(String(init?.body)) as unknown });
    return new Response(body, { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetchFn, asked };
}

describe("ChatApiError.retryable", () => {
  it("is true for what the same message might get through next time", () => {
    for (const status of [0, 429, 502, 504]) {
      assert.equal(new ChatApiError(status, "x").retryable, true, String(status));
    }
  });

  it("is false for a refused picture and for chat switched off", () => {
    for (const status of [400, 413, 503, 500, 401]) {
      assert.equal(new ChatApiError(status, "x").retryable, false, String(status));
    }
  });

  it("means the same on the socket: every error code maps to the POST's status", () => {
    assert.equal(new ChatApiError(CHAT_ERROR_STATUS.busy, "x").retryable, true);
    assert.equal(new ChatApiError(CHAT_ERROR_STATUS.rate_limited, "x").retryable, true);
    assert.equal(new ChatApiError(CHAT_ERROR_STATUS.image_too_large, "x").retryable, false);
    assert.equal(new ChatApiError(CHAT_ERROR_STATUS.chat_disabled, "x").retryable, false);
  });
});

describe("the request", () => {
  it("sends history as text only: a past picture stays on this device", () => {
    const fields = chatRequestFields(
      "u-1",
      "and this one?",
      [{ role: "user", content: "what is this", image: "data:image/png;base64,AAAA", speak: "s" }],
      "t-1",
      "data:image/jpeg;base64,BBBB",
    );
    assert.deepEqual(fields, {
      message: "and this one?",
      uid: "u-1",
      thread: "t-1",
      history: [{ role: "user", content: "what is this" }],
      image: "data:image/jpeg;base64,BBBB",
    });
  });
});

describe("the POST", () => {
  it("answers with the reply, and the signature only a photo's reply has", async () => {
    const { fetchFn, asked } = answering(200, JSON.stringify({ reply: "Hello", speak: "sig" }));
    const reply = await sendChatMessage(config({ fetch: fetchFn }), "hi", [], "t-1");
    assert.deepEqual(reply, { reply: "Hello", speak: "sig", shared: false });
    assert.equal(asked[0]!.url, "http://server/api/chat/text");
    assert.equal((asked[0]!.body as { uid: string }).uid, "u-test");
  });

  it("carries the server's own words into the error", async () => {
    const { fetchFn } = answering(
      413,
      JSON.stringify({ error: "image_too_large", message: "Too big." }),
    );
    await assert.rejects(sendChatMessage(config({ fetch: fetchFn }), "hi", [], "t"), (err) => {
      assert.ok(err instanceof ChatApiError);
      assert.equal(err.status, 413);
      assert.equal(err.message, "Too big.");
      return true;
    });
  });

  it("calls an unreachable server retryable, whatever the browser said", async () => {
    const down = (async () => {
      throw new TypeError("Failed to fetch");
    }) as typeof fetch;
    await assert.rejects(sendChatMessage(config({ fetch: down }), "hi", [], "t"), (err) => {
      assert.ok(err instanceof ChatApiError && err.retryable);
      assert.match(err.message, /Could not reach http:\/\/server/);
      return true;
    });
  });

  it("reports a 200 with no reply in it rather than showing nothing", async () => {
    const { fetchFn } = answering(200, "{}");
    await assert.rejects(sendChatMessage(config({ fetch: fetchFn }), "hi", [], "t"), /no reply/);
  });
});

describe("the chat socket", () => {
  it("shows the reply as it is written, then resolves with the cleaned one", async () => {
    const net = sockets();
    const chat = new ChatSocket(config({ openSocket: net.open }));
    const deltas: string[] = [];
    const pending = chat.send("hi", [], "t-1", undefined, (soFar) => deltas.push(soFar));
    net.last().open();
    await settle();

    assert.equal(net.last().url, "ws://server/chat");
    const sent = net.last().json()[0] as { type: string; id: string; uid: string };
    assert.equal(sent.type, "chat");
    assert.equal(sent.uid, "u-test");

    net.last().receiveJson({ type: "delta", id: sent.id, text: "It is " });
    net.last().receiveJson({ type: "delta", id: sent.id, text: "**Monday**" });
    net.last().receiveJson({ type: "done", id: sent.id, reply: "It is Monday.", shared: true });

    assert.deepEqual(await pending, { reply: "It is Monday.", speak: null, shared: true });
    assert.deepEqual(deltas, ["It is ", "It is **Monday**"]);
  });

  it("turns an error frame into the error the POST would have thrown", async () => {
    const net = sockets();
    const chat = new ChatSocket(config({ openSocket: net.open }));
    const pending = chat.send("hi", [], "t");
    net.last().open();
    await settle();
    const { id } = net.last().json()[0] as { id: string };
    net.last().receiveJson({ type: "error", id, code: "busy", message: "One at a time." });

    await assert.rejects(pending, (err) => {
      assert.ok(err instanceof ChatApiError);
      assert.equal(err.status, 429);
      assert.equal(err.retryable, true);
      assert.equal(err.message, "One at a time.");
      return true;
    });
  });

  it("fails what was waiting when the connection drops, and opens a new one next time", async () => {
    const net = sockets();
    const chat = new ChatSocket(config({ openSocket: net.open }));
    const pending = chat.send("hi", [], "t");
    net.last().open();
    await settle();
    net.last().drop();
    await assert.rejects(pending, (err) => err instanceof ChatApiError && err.retryable);

    const again = chat.send("hi again", [], "t");
    assert.equal(net.all.length, 2);
    net.last().open();
    await settle();
    const { id } = net.last().json()[0] as { id: string };
    net.last().receiveJson({ type: "done", id, reply: "Back." });
    assert.equal((await again).reply, "Back.");
  });

  it("says the server could not be reached when the socket never opens", async () => {
    const net = sockets();
    const chat = new ChatSocket(config({ openSocket: net.open }));
    const pending = chat.send("hi", [], "t");
    net.last().drop();
    await assert.rejects(pending, /Could not reach ws:\/\/server/);
  });

  it("shares one socket between messages", async () => {
    const net = sockets();
    const chat = new ChatSocket(config({ openSocket: net.open }));
    const first = chat.send("one", [], "t");
    const second = chat.send("two", [], "t");
    net.last().open();
    await settle();
    assert.equal(net.all.length, 1);
    for (const frame of net.last().json() as { id: string }[]) {
      net.last().receiveJson({ type: "done", id: frame.id, reply: frame.id });
    }
    const [a, b] = await Promise.all([first, second]);
    assert.notEqual(a.reply, b.reply);
  });
});
