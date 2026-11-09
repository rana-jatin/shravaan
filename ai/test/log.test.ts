/**
 * LOG_LEVEL, which .env.example documented as NOT IMPLEMENTED for as long as
 * it existed. The rule that matters most is the unset one: no filtering at
 * all, so turning this on changed nothing for a deployment that never set it.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "@sp-i/shared/config/env.ts";
import { atLevel, type Log } from "@sp-i/shared/domain/log.ts";

function recorder(): { log: Log; levels: string[] } {
  const levels: string[] = [];
  return { log: (level) => levels.push(level), levels };
}

/** The same isolated environment `testConfig` boots in, plus LOG_LEVEL. */
function withLogLevel<T>(value: string | undefined, fn: () => T): T {
  const saved = process.env;
  try {
    process.env = {
      SARVAM_API_KEY: "test-key-never-used-no-sockets-are-opened",
      ...(value === undefined ? {} : { LOG_LEVEL: value }),
    };
    return fn();
  } finally {
    process.env = saved;
  }
}

describe("atLevel", () => {
  it("is the logger itself when no level is set: every line, as before", () => {
    const { log } = recorder();
    assert.equal(atLevel(null, log), log);
  });

  it("drops what is below the floor and keeps the floor and above", () => {
    const r = recorder();
    const log = atLevel("warn", r.log);
    for (const level of ["debug", "info", "warn", "error"]) log(level, "m");
    assert.deepEqual(r.levels, ["warn", "error"]);
  });

  it("always writes a level it cannot rank, rather than lose it", () => {
    const r = recorder();
    atLevel("error", r.log)("verbose", "a typo at a call site");
    assert.deepEqual(r.levels, ["verbose"]);
  });

  it("passes the message and extras through untouched", () => {
    const seen: unknown[] = [];
    atLevel("info", (level, msg, extra) => seen.push([level, msg, extra]))("info", "m", { k: 1 });
    assert.deepEqual(seen, [["info", "m", { k: 1 }]]);
  });
});

describe("LOG_LEVEL", () => {
  it("is null when unset or blank", () => {
    assert.equal(
      withLogLevel(undefined, () => loadConfig().logLevel),
      null,
    );
    assert.equal(
      withLogLevel("  ", () => loadConfig().logLevel),
      null,
    );
  });

  it("reads a level in any case", () => {
    assert.equal(
      withLogLevel("WARN", () => loadConfig().logLevel),
      "warn",
    );
  });

  it("refuses to boot on anything else, because somebody who set it meant to filter", () => {
    assert.throws(() => withLogLevel("verbose", () => loadConfig()), /LOG_LEVEL must be one of/);
  });
});
