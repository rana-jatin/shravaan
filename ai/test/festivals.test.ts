/**
 * The festival table's shape.
 *
 * These are the mistakes typecheck cannot see: a relative rule pointing at a
 * key that was renamed, two rows that lean on each other, a Nanakshahi date on
 * a Jain row. Whether a rule lands on the RIGHT day is a resolver question, and
 * it gets golden dates once there is a resolver to ask.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  FESTIVALS,
  HIJRI_MONTHS,
  RECURRING,
  TRADITIONS,
  type Festival,
} from "../src/domain/panchang/festivals.ts";
import { findByName } from "../src/domain/panchang/lookup.ts";

const byKey = new Map(FESTIVALS.map((f) => [f.key, f]));

describe("festival table", () => {
  it("has unique snake_case keys across festivals and recurring days", () => {
    const keys = [...FESTIVALS, ...RECURRING].map((f) => f.key);
    assert.equal(new Set(keys).size, keys.length);
    for (const key of keys) assert.match(key, /^[a-z][a-z0-9_]*$/, key);
  });

  it("gives every tradition something to say", () => {
    for (const tradition of TRADITIONS) {
      const count = FESTIVALS.filter((f) => f.traditions.includes(tradition)).length;
      assert.ok(count >= 10, `${tradition} has only ${count} festivals`);
    }
  });

  it("names at least one tradition and one alias on every row", () => {
    for (const f of [...FESTIVALS, ...RECURRING]) {
      assert.ok(f.traditions.length > 0, f.key);
      assert.ok(f.aliases.length > 0, f.key);
      for (const alias of f.aliases) assert.equal(alias, alias.trim(), f.key);
    }
  });

  it("resolves every relative rule to a real row, without a cycle", () => {
    for (const start of FESTIVALS) {
      const seen = new Set<string>();
      let row: Festival | undefined = start;
      while (row?.rule.kind === "relative") {
        assert.ok(!seen.has(row.key), `cycle through ${start.key}`);
        seen.add(row.key);
        const target: Festival | undefined = byKey.get(row.rule.to);
        assert.ok(target, `${row.key} points at missing "${row.rule.to}"`);
        row = target;
      }
    }
  });

  it("keeps sect on Jain rows and Nanakshahi dates on Sikh rows", () => {
    for (const f of FESTIVALS) {
      if (f.sect) assert.ok(f.traditions.includes("jain"), f.key);
      if (f.nanakshahi2003) {
        assert.ok(f.traditions.includes("sikh"), f.key);
        const { month, date } = f.nanakshahi2003;
        const days = new Date(Date.UTC(2001, month, 0)).getUTCDate();
        assert.ok(month >= 1 && month <= 12 && date >= 1 && date <= days, f.key);
      }
    }
    for (const r of RECURRING) if (r.sect) assert.ok(r.traditions.includes("jain"), r.key);
  });

  it("has sane spans and solar dates", () => {
    for (const f of FESTIVALS) {
      if (f.span) {
        for (const n of [f.span.daysBefore, f.span.daysAfter]) {
          assert.ok(Number.isInteger(n) && n >= 0 && n <= 14, f.key);
        }
      }
      if (f.rule.kind === "solar_date") {
        assert.ok(f.rule.date >= 1 && f.rule.date <= 32, f.key);
      }
      if (f.rule.kind === "relative") assert.ok(Number.isInteger(f.rule.days), f.key);
    }
  });
});

describe("Muslim rows", () => {
  const isHijri = (f: Festival) => f.rule.kind === "hijri" || f.rule.kind === "hijri_month";

  it("numbers the Hijri months the way domain/hijri/calendar.ts does", () => {
    assert.equal(HIJRI_MONTHS.length, 12);
    assert.equal(HIJRI_MONTHS.indexOf("muharram") + 1, 1);
    assert.equal(HIJRI_MONTHS.indexOf("ramadan") + 1, 9);
    assert.equal(HIJRI_MONTHS.indexOf("dhu_al_hijjah") + 1, 12);
  });

  it("gives Hijri rules to Muslim rows, and only to them", () => {
    for (const f of FESTIVALS) {
      assert.equal(isHijri(f), f.traditions.includes("muslim"), f.key);
      if (isHijri(f)) assert.deepEqual(f.traditions, ["muslim"], f.key);
    }
  });

  it("keeps sect, solemn and onlyWhenAsked off every other tradition's rows", () => {
    // Hindu, Sikh and Jain rows are as they were; these fields are new with the
    // Muslim ones, and the offering rules in tools/panchang.ts assume as much.
    for (const f of FESTIVALS) {
      if (f.muslimSect || f.solemn || f.onlyWhenAsked) {
        assert.ok(f.traditions.includes("muslim"), f.key);
      }
    }
  });

  it("names a real day of the month, and never leans a relative rule on one", () => {
    for (const f of FESTIVALS) {
      if (f.rule.kind === "hijri") {
        assert.ok(Number.isInteger(f.rule.day) && f.rule.day >= 1 && f.rule.day <= 30, f.key);
      }
      if (f.rule.kind === "relative") {
        const target = byKey.get(f.rule.to);
        assert.ok(target && !isHijri(target), `${f.key} leans on a Hijri row`);
      }
    }
  });

  it("keeps Muslim and other festival names apart", () => {
    // Asked for "Choti Eid", nobody should hear about Choti Diwali, and the
    // other way round — the name lookup's looser passes must not bridge them.
    const muslim = (f: Festival) => f.traditions.includes("muslim");
    for (const f of FESTIVALS) {
      for (const alias of f.aliases) {
        const crossed = findByName(alias)
          .filter((m) => m.kind === "festival" && muslim(m.row) !== muslim(f))
          .map((m) => m.row.key);
        assert.deepEqual(crossed, [], `${f.key}: "${alias}"`);
      }
    }
    for (const r of RECURRING) {
      for (const alias of r.aliases) {
        const crossed = findByName(alias)
          .filter((m) => m.kind === "festival" && muslim(m.row))
          .map((m) => m.row.key);
        assert.deepEqual(crossed, [], `${r.key}: "${alias}"`);
      }
    }
  });
});
