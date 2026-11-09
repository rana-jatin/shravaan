/**
 * The voice a written reply is read aloud in.
 *
 * The first test is the drift guard: every language the product speaks names
 * itself in its own script in languages.json, and each of those names must
 * come back as that language. Add a language to the matrix without its script
 * here, and this fails rather than a person hearing their reply in English.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SPEAKABLE } from "../src/domain/languages.ts";
import { languageOfScript } from "../src/domain/script-language.ts";

describe("languageOfScript", () => {
  it("reads every speakable language's own name as that language", () => {
    for (const lang of SPEAKABLE) {
      assert.ok(lang.endonym, `${lang.code} has no endonym to test with`);
      assert.equal(languageOfScript(lang.endonym, lang.code), lang.code, lang.name);
    }
  });

  it("takes Devanagari as Hindi unless the person is known to speak Marathi", () => {
    assert.equal(languageOfScript("मराठी"), "hi-IN");
    assert.equal(languageOfScript("मराठी", "mr-IN"), "mr-IN");
    assert.equal(languageOfScript("मराठी", "hi-IN"), "hi-IN");
  });

  it("never lets the person's language override what the text is written in", () => {
    assert.equal(languageOfScript("It is a strip of Dolo 650.", "ta-IN"), "en-IN");
    assert.equal(languageOfScript("இது டோலோ 650 மாத்திரை.", "hi-IN"), "ta-IN");
  });

  it("keeps a Hindi reply Hindi when it names an English brand", () => {
    assert.equal(languageOfScript("यह DOLO-650 की पट्टी है, इसकी समाप्ति 08/2027 है।"), "hi-IN");
  });

  it("keeps an English reply English when it quotes one word of Tamil", () => {
    assert.equal(
      languageOfScript('The carton says "மாத்திரை" under the brand name, which means tablet.'),
      "en-IN",
    );
  });

  it("counts no digits or punctuation for anybody", () => {
    assert.equal(languageOfScript("08/2027 — 650 mg"), "en-IN");
    assert.equal(languageOfScript("…"), "en-IN");
    assert.equal(languageOfScript(""), "en-IN");
  });
});
