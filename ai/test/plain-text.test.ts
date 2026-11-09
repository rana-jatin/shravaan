/**
 * Markdown out, content kept.
 *
 * The inputs below are lines the vision model actually returned for a medicine
 * carton (`npm run verify:vision`, 2026-09-27/28), and the second half of the
 * suite is the half that matters: text that LOOKS like markup and is part of
 * what was printed.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { plainText } from "../src/domain/plain-text.ts";

describe("plainText — what it removes", () => {
  it("unwraps bold", () => {
    assert.equal(plainText("**GLUCONORM-500**"), "GLUCONORM-500");
    assert.equal(
      plainText("It says **Metformin Hydrochloride 500 mg** on it."),
      "It says Metformin Hydrochloride 500 mg on it.",
    );
  });

  it("unwraps an italic note, parentheses and all", () => {
    assert.equal(
      plainText("*(Note: The other fragments are cut off.)*"),
      "(Note: The other fragments are cut off.)",
    );
  });

  it("turns markdown bullets into a bullet a person reads", () => {
    assert.equal(
      plainText("*   B.No. MT24519\n*   **EXP. 08/2027**\n- Call the pharmacy"),
      "• B.No. MT24519\n• EXP. 08/2027\n• Call the pharmacy",
    );
  });

  it("drops headings' hashes and whole-line rules", () => {
    assert.equal(plainText("## Body Text\n---\nStore below 25°C"), "Body Text\n\nStore below 25°C");
  });

  it("keeps a link's address, since the text alone would lose it", () => {
    assert.equal(
      plainText("See [the leaflet](https://example.org/leaflet)."),
      "See the leaflet (https://example.org/leaflet).",
    );
  });

  it("unwraps inline code", () => {
    assert.equal(plainText("Batch `MT24519`"), "Batch MT24519");
  });
});

describe("plainText — what it must leave alone", () => {
  it("keeps a label's dotted and dashed leaders", () => {
    const line = "Metformin Hydrochloride I.P. ------- 500 mg";
    assert.equal(plainText(line), line);
    assert.equal(plainText("I.P. ......... 500 mg"), "I.P. ......... 500 mg");
  });

  it("keeps arithmetic and snake_case", () => {
    assert.equal(plainText("5 * 3 = 15"), "5 * 3 = 15");
    assert.equal(plainText("file_name_here"), "file_name_here");
  });

  it("keeps a hyphenated line that is not a bullet", () => {
    assert.equal(plainText("Baddi (H.P.) - 173205"), "Baddi (H.P.) - 173205");
  });

  it("keeps Indic text exactly", () => {
    const hindi = "इस पर Metformin Hydrochloride 500 mg लिखा है।";
    assert.equal(plainText(hindi), hindi);
  });

  it("leaves plain text untouched", () => {
    const reply = "That looks like a strip of Dolo 650.\n\nWhat would you like to know?";
    assert.equal(plainText(reply), reply);
  });
});
