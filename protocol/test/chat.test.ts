/**
 * The chat protocol against its own fixtures, as device.test.ts does for the
 * device protocol: every server frame parses unchanged, and every frame type
 * has an example.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CHAT_REQUEST_ID,
  isChatErrorCode,
  parseChatServerMessage,
  type ChatServerMessage,
} from "../src/chat.ts";

const FIXTURES = join(import.meta.dirname, "..", "fixtures", "chat");

function fixtures(dir: string): { name: string; type: string; raw: Record<string, unknown> }[] {
  return readdirSync(join(FIXTURES, dir))
    .filter((f) => f.endsWith(".json"))
    .map((f) => ({
      name: f,
      type: f.replace(/\.json$/, "").split(".")[0] ?? "",
      raw: JSON.parse(readFileSync(join(FIXTURES, dir, f), "utf8")) as Record<string, unknown>,
    }));
}

test("every server frame parses unchanged, as the type its filename names", () => {
  for (const f of fixtures("server-to-client")) {
    const parsed = parseChatServerMessage(f.raw);
    assert.ok(parsed, f.name);
    assert.equal(parsed.type, f.type, f.name);
    assert.deepEqual(parsed, f.raw, f.name);
  }
});

test("every server frame type has a fixture", () => {
  const types: Record<ChatServerMessage["type"], true> = { delta: true, done: true, error: true };
  assert.deepEqual(
    [...new Set(fixtures("server-to-client").map((f) => f.type))].sort(),
    Object.keys(types).sort(),
  );
});

test("every client fixture is a chat request with a usable id", () => {
  for (const f of fixtures("client-to-server")) {
    assert.equal(f.raw["type"], "chat", f.name);
    assert.match(String(f.raw["id"]), CHAT_REQUEST_ID, f.name);
  }
});

test("a server frame missing a required field, or with an unknown code, is refused", () => {
  assert.equal(parseChatServerMessage({ type: "delta", id: "m" }), null);
  assert.equal(parseChatServerMessage({ type: "done", id: "m" }), null);
  assert.equal(
    parseChatServerMessage({ type: "error", id: "m", code: "oops", message: "x" }),
    null,
  );
  assert.equal(parseChatServerMessage({ type: "hello" }), null);
  assert.equal(parseChatServerMessage(null), null);
});

test("error codes are a closed set", () => {
  assert.equal(isChatErrorCode("busy"), true);
  assert.equal(isChatErrorCode("toString"), false, "not fooled by Object.prototype");
  assert.equal(isChatErrorCode(4), false);
});
