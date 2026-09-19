/**
 * The offline table of Indian places the panchang asks when nobody configured a
 * home — and the renames weather reads from the same module.
 *
 * A wrong city is the failure that cannot be heard: a sunrise for Amravati
 * given to somebody in Amaravati is a plausible time, spoken fluently, 600 km
 * off. So the table's invariants are asserted here, and the six cities the
 * golden almanac tests are pinned to must carry those tests' coordinates.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { INDIAN_PLACES, PLACE_ALIASES, findPlace } from "../src/domain/places.ts";
import { normaliseName } from "../src/domain/spelling.ts";

function found(query: string): string | null {
  const m = findPlace(query);
  return m.kind === "found" ? m.place.name : null;
}

describe("the Indian place table", () => {
  it("holds only places inside India, each once, in India's zone", () => {
    const names = new Set<string>();
    for (const p of INDIAN_PLACES) {
      assert.ok(p.latitude > 6 && p.latitude < 37.5, `${p.name} latitude`);
      assert.ok(p.longitude > 68 && p.longitude < 97.5, `${p.name} longitude`);
      assert.equal(p.timezone, "Asia/Kolkata", p.name);
      assert.ok(!names.has(p.name), `${p.name} twice`);
      names.add(p.name);
    }
  });

  it("never lets one place's other name be another place's name", () => {
    const owner = new Map<string, string>();
    for (const p of INDIAN_PLACES) {
      for (const n of [p.name, ...p.aliases]) {
        const k = normaliseName(n);
        const seen = owner.get(k);
        assert.ok(seen === undefined || seen === p.name, `${n}: ${seen} and ${p.name}`);
        owner.set(k, p.name);
      }
    }
  });

  it("knows every city the weather renames point at", () => {
    for (const current of Object.values(PLACE_ALIASES)) {
      assert.equal(found(current), current);
    }
  });

  it("carries the golden tests' coordinates for the cities they are pinned to", () => {
    // ai/test/panchang.test.ts — every almanac value there was matched to Drik
    // Panchang at exactly these coordinates.
    const golden: Record<string, [number, number]> = {
      Delhi: [28.635556, 77.224444],
      Chennai: [13.087778, 80.278333],
      Kochi: [9.939722, 76.26],
      Kolkata: [22.5697, 88.3697],
      Bhubaneswar: [20.2724, 85.8338],
      Amritsar: [31.634, 74.8723],
    };
    for (const [name, [lat, lon]] of Object.entries(golden)) {
      const m = findPlace(name);
      assert.equal(m.kind, "found", name);
      if (m.kind !== "found") continue;
      assert.ok(Math.abs(m.place.latitude - lat) < 0.05, `${name} latitude`);
      assert.ok(Math.abs(m.place.longitude - lon) < 0.05, `${name} longitude`);
    }
  });
});

describe("finding a place by the name somebody said", () => {
  it("matches a name whatever its case, accents or trailing 'city'", () => {
    assert.equal(found("chennai"), "Chennai");
    assert.equal(found("  VARANASI "), "Varanasi");
    assert.equal(found("Mysore city"), "Mysuru");
    assert.equal(found("Pune"), "Pune");
    assert.equal(found("Puri"), "Puri");
  });

  it("knows the names people have said all their lives", () => {
    assert.equal(found("Madras"), "Chennai");
    assert.equal(found("Bombay"), "Mumbai");
    assert.equal(found("Allahabad"), "Prayagraj");
    assert.equal(found("Kashi"), "Varanasi");
    assert.equal(found("Dilli"), "Delhi");
    assert.equal(found("Port Blair"), "Sri Vijaya Puram");
  });

  it("bridges romanisations of the same name", () => {
    assert.equal(found("Varanashi"), "Varanasi");
    assert.equal(found("Bengalooru"), "Bengaluru");
    assert.equal(found("Thiruvananthapuram"), "Thiruvananthapuram");
    assert.equal(found("Tiruvanantapuram"), "Thiruvananthapuram");
  });

  it("reads 'City, State', and uses the state only to choose between two", () => {
    assert.equal(found("Chennai, Tamil Nadu"), "Chennai");
    assert.equal(found("Amrawati, Maharashtra"), "Amravati");
    assert.equal(found("Amrawati, Andhra Pradesh"), "Amaravati");
  });

  it("returns both places when a spelling fits two, instead of choosing", () => {
    const m = findPlace("Amrawati");
    assert.equal(m.kind, "ambiguous");
    if (m.kind === "ambiguous") {
      assert.deepEqual(m.candidates.map((c) => c.name).sort(), ["Amaravati", "Amravati"]);
    }
    // Spelt exactly, each is itself.
    assert.equal(found("Amravati"), "Amravati");
    assert.equal(found("Amaravati"), "Amaravati");
  });

  it("matches the whole name, never a piece of one", () => {
    assert.equal(findPlace("New Bombay").kind, "unknown");
    assert.equal(findPlace("Old Delhi Road").kind, "unknown");
  });

  it("does not guess a place outside the table, or from a fragment", () => {
    assert.equal(findPlace("London").kind, "unknown");
    assert.equal(findPlace("Kathmandu").kind, "unknown");
    assert.equal(findPlace("de").kind, "unknown");
    assert.equal(findPlace("").kind, "unknown");
  });
});
