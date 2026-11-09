/**
 * The photo half of the chat endpoint, as pure functions.
 *
 * `splitPrinted` is the one with a victim: if the printed words leaked into
 * the reply, somebody would be shown the model's working notes; if the reply
 * leaked into the notes, a follow-up would quote the model to itself as though
 * it were the label.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  IMAGE_ONLY_PROMPT,
  IMAGE_RULES,
  PhotoNotes,
  photoNotesBlock,
  splitPrinted,
} from "../src/composition/chat-photo.ts";

describe("splitPrinted", () => {
  it("parts the reply from the printed words after the marker", () => {
    const raw = "That is a strip of Dolo 650.\n[[PRINTED TEXT]]\nDOLO-650\nEXP. 08/2027";
    assert.deepEqual(splitPrinted(raw), {
      reply: "That is a strip of Dolo 650.",
      printed: "DOLO-650\nEXP. 08/2027",
    });
  });

  it("finds the marker however the model spaced or cased it", () => {
    const { reply, printed } = splitPrinted("Here it is.\n\n[[ printed text ]]\nDOLO-650");
    assert.equal(reply, "Here it is.");
    assert.equal(printed, "DOLO-650");
  });

  it("shows the whole reply, and keeps nothing, when the marker is missing", () => {
    assert.deepEqual(splitPrinted("  A photo of a garden.  "), {
      reply: "A photo of a garden.",
      printed: null,
    });
  });

  it("keeps nothing when the section is empty", () => {
    assert.deepEqual(splitPrinted("A garden.\n[[PRINTED TEXT]]\n"), {
      reply: "A garden.",
      printed: null,
    });
  });

  it("still hides the section when the model drops the closing brackets", () => {
    // Verbatim shape from a Tamil reply in the probe, which a strict match
    // showed to the person in full.
    const raw = "என்ன உதவி வேண்டும்?\n\n[[PRINTED TEXT\nGLUCONORM-500\nEXP. 08/2027";
    assert.deepEqual(splitPrinted(raw), {
      reply: "என்ன உதவி வேண்டும்?",
      printed: "GLUCONORM-500\nEXP. 08/2027",
    });
  });

  it("does not split on the words 'printed text' in an ordinary sentence", () => {
    const raw = "The printed text on the strip is faded.";
    assert.deepEqual(splitPrinted(raw), { reply: raw, printed: null });
  });

  it("keeps nothing when the model says there is nothing printed", () => {
    for (const none of ["No printed text visible.", "None", "Nothing is printed on it."]) {
      assert.equal(splitPrinted(`White tablets.\n[[PRINTED TEXT]]\n${none}`).printed, null);
    }
  });

  it("shows the printed words rather than nothing, when they are all it wrote", () => {
    assert.deepEqual(splitPrinted("[[PRINTED TEXT]]\nDOLO-650"), {
      reply: "DOLO-650",
      printed: "DOLO-650",
    });
  });
});

describe("IMAGE_ONLY_PROMPT", () => {
  it("names no language — measured and decided, see its comment", () => {
    assert.ok(!/reply in/i.test(IMAGE_ONLY_PROMPT));
  });
});

describe("IMAGE_RULES", () => {
  it("carries each rule the probe measured a reason for", () => {
    for (const rule of [
      /ONE photo/,
      /never add a line that is not there/,
      /Never say what a medicine is for, or how much or when to take it/,
      /Never guess what a loose tablet is/,
      /check it on the pack too/,
      /ask for a closer photo/,
      /\[\[PRINTED TEXT\]\]/,
    ]) {
      assert.match(IMAGE_RULES, rule);
    }
  });
});

describe("PhotoNotes", () => {
  const t0 = new Date("2026-09-28T10:00:00Z");
  const later = (ms: number) => new Date(t0.getTime() + ms);

  it("hands back a conversation's notes within the window, and not after", () => {
    const notes = new PhotoNotes(60_000);
    notes.put("u1|thread", "DOLO-650", t0);
    assert.equal(notes.get("u1|thread", later(60_000)), "DOLO-650");
    assert.equal(notes.get("u1|thread", later(60_001)), null);
  });

  it("keeps each conversation's notes to itself", () => {
    const notes = new PhotoNotes(60_000);
    notes.put("u1|a", "DOLO-650", t0);
    assert.equal(notes.get("u1|b", t0), null);
    assert.equal(notes.get("u2|a", t0), null);
  });

  it("replaces an older photo's words with the newer one's", () => {
    const notes = new PhotoNotes(60_000);
    notes.put("k", "first", t0);
    notes.put("k", "second", later(1000));
    assert.equal(notes.get("k", later(1000)), "second");
  });

  it("caps what one photo can put into a system message", () => {
    const notes = new PhotoNotes(60_000);
    notes.put("k", "x".repeat(10_000), t0);
    assert.ok(notes.get("k", t0)!.length <= 1500);
  });
});

describe("photoNotesBlock", () => {
  it("carries the words and the same caution the photo reply did", () => {
    const block = photoNotesBlock("B.No. MT24519\nEXP. 08/2027");
    assert.match(block, /B\.No\. MT24519\nEXP\. 08\/2027/);
    assert.match(block, /end it with one short sentence asking them to check that on the pack/);
    assert.match(block, /send the photo again/);
  });
});
