/**
 * The browser's copy of the speakable languages against the server's. The
 * copy exists because `shared` is not safe in a browser; this test is why it
 * cannot quietly fall behind.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SPEAKABLE_LANGUAGES } from "../src/languages.ts";

test("names the same languages, in the same order, as the server speaks", () => {
  const file = join(
    import.meta.dirname,
    "..",
    "..",
    "..",
    "shared",
    "src",
    "config",
    "languages.json",
  );
  const server = JSON.parse(readFileSync(file, "utf8")) as {
    speakable: { code: string; name: string }[];
  };
  assert.deepEqual(
    SPEAKABLE_LANGUAGES,
    server.speakable.map(({ code, name }) => ({ code, name })),
  );
});
