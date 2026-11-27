/**
 * A device that holds its microphone until somebody wakes it.
 *
 * What these pin is the part of a wake word that lives on the server — W-1 of
 * the wake-word plan, buildable before any model exists: the session opens at
 * hello, the ASR socket waits for the wake, and it goes back to sleep when the
 * conversation goes quiet. The device side is a key press for now
 * (`npm run device -w ai -- --push-to-talk`).
 *
 * Three properties carry the weight, and each has a way of failing silently:
 *
 *   - A reminder still reaches somebody nobody has woken, and their answer is
 *     heard without a wake word. Otherwise every dose becomes an email to the
 *     family and the device never said a word.
 *   - The first word after a wake is not lost to a socket still connecting.
 *     The first word is the one that is "bachao".
 *   - Going to sleep is not an outage. Fed to the reopen ladder, a quiet
 *     afternoon would walk it to Deepgram — out of the country.
 *
 * And the default is untouched: a device that does not ask for any of this
 * streams all day, exactly as every device did before.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "@sp-i/shared/config/env.ts";
import { ASR_CONNECT_BUFFER_MS } from "../src/orchestrator/session-deps.ts";
import { emailChannel } from "../src/notify/email.ts";
import type { MailMessage } from "../src/providers/smtp.ts";
import { EmergencyAlerter } from "../src/tools/emergency.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { callsTool, makeSession, says, settle, testConfig, waitFor } from "./helpers.ts";

/**
 * A long quiet time by default, so a test about something else never races a
 * sleep. The sleep tests pass a short one.
 */
function wakeConfig(idleMs = 60_000) {
  return testConfig({
    echoGuard: {
      suppressionWindowMs: 0,
      requireTranscript: true,
      selfEchoThreshold: 0.6,
      halfDuplex: false,
    },
    listening: { idleMs },
  });
}

type Over = Parameters<typeof makeSession>[0];

/** A session whose device said `listen: "on_wake"`, opened. */
async function onWake(over: Over = {}) {
  const h = makeSession({ listen: "on_wake", cfg: wakeConfig(), ...over });
  await h.session.start();
  return h;
}

function sent(h: ReturnType<typeof makeSession>, type: string): number {
  return h.device.control.filter((m) => m["type"] === type).length;
}

/** 80 ms at 16 kHz, marked so a test can tell frames apart. */
function frame(mark: number): Buffer {
  return Buffer.alloc(2560, mark);
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

const REMINDER = { reason: "test_reminder", text: () => "Dawa ka samay ho gaya." };

describe("listening — a device that streams all day", () => {
  it("opens its ASR at hello and hears no listen or sleep, as it always has", async () => {
    const h = makeSession();
    await h.session.start();

    assert.equal(h.asrs.length, 1);
    h.session.pushAudio(frame(1));
    assert.equal(h.asr().sent.length, 1, "not held for an open — the old path, unchanged");

    // A stray wake from a confused device changes nothing.
    h.session.wake("push_to_talk");
    assert.equal(h.asrs.length, 1);
    assert.equal(sent(h, "listen"), 0);
    assert.equal(sent(h, "sleep"), 0);
  });

  it("reads as always listening, with no ear for anybody to wake", async () => {
    const h = makeSession();
    await h.session.start();

    assert.equal(h.session.wakesOnDemand, false);
    assert.equal(h.session.listening, true);
  });
});

describe("listening — a device that waits to be woken", () => {
  it("opens the session and the voice at hello, and no ASR", async () => {
    const h = await onWake();

    assert.equal(h.asrs.length, 0);
    assert.equal(h.ttss.length, 1, "a reminder has to be sayable before anybody wakes it");
    assert.equal(h.session.phase, "listening");
  });

  it("does not open one for audio that arrives before a wake", async () => {
    const h = await onWake();
    h.session.pushAudio(frame(1));
    assert.equal(h.asrs.length, 0);
  });

  it("opens one on a wake and tells the device to stream", async () => {
    const h = await onWake();
    h.session.wake("push_to_talk");

    assert.equal(h.asrs.length, 1);
    assert.equal(h.asr().connects, 1);
    assert.equal(sent(h, "listen"), 1);
    assert.ok(h.logs.some((l) => l.msg === "asr waking" && l.extra["trigger"] === "push_to_talk"));
  });

  it("only restarts the quiet time for a wake while already awake", async () => {
    const h = await onWake();
    h.session.wake("push_to_talk");
    h.session.wake("push_to_talk");

    assert.equal(h.asrs.length, 1);
    assert.equal(sent(h, "listen"), 1);
  });

  it("holds what arrives while the socket connects, and hands it over in order", async () => {
    const h = await onWake();
    h.session.wake("push_to_talk");

    h.session.pushAudio(frame(1));
    h.session.pushAudio(frame(2));
    assert.equal(h.asr().sent.length, 0, "the real socket would have dropped these");

    h.asr().open();
    h.session.pushAudio(frame(3));

    assert.deepEqual(
      h.asr().sent.map((b) => b[0]),
      [1, 2, 3],
    );
  });

  it("holds only the newest few seconds", async () => {
    const h = await onWake();
    h.session.wake("push_to_talk");
    for (let i = 0; i < 50; i++) h.session.pushAudio(frame(i));

    h.asr().open();

    const cap = (16000 * 2 * ASR_CONNECT_BUFFER_MS) / 1000;
    const bytes = h.asr().sent.reduce((n, b) => n + b.length, 0);
    assert.ok(bytes <= cap, `${bytes} bytes held, over the ${cap}-byte bound`);
    assert.equal(h.asr().sent.at(-1)![0], 49, "the newest frame survives");
    assert.ok(h.asr().sent[0]![0]! > 0, "the oldest were the ones let go");
  });

  it("hears a call for help as the first thing said after a wake", async () => {
    const mail: MailMessage[] = [];
    const alerter = new EmergencyAlerter({
      channels: [emailChannel(async (m) => void mail.push(m))],
      contacts: [{ name: "Asha", email: "asha@example.invalid" }],
    });
    const h = await onWake({ alerter });

    h.session.wake("push_to_talk");
    h.session.pushAudio(frame(1));
    h.asr().open();
    h.asr().utterance("bachao");

    await waitFor(() => mail.length === 1, "the alert");
  });

  it("honours a wake that arrives before the session has opened", async () => {
    // The device is told `ready` before start() runs, so a key pressed the
    // instant it arrives can land during the store read.
    const h = makeSession({ listen: "on_wake", cfg: wakeConfig() });
    h.session.wake("push_to_talk");
    h.session.pushAudio(frame(7));
    assert.equal(h.asrs.length, 0);

    await h.session.start();
    assert.equal(h.asrs.length, 1);
    assert.equal(sent(h, "listen"), 1);

    h.asr().open();
    assert.deepEqual(
      h.asr().sent.map((b) => b[0]),
      [7],
    );
  });
});

describe("listening — going back to sleep", () => {
  it("closes the ASR once the conversation is quiet, and says so", async () => {
    const h = await onWake({ cfg: wakeConfig(20) });
    h.session.wake("push_to_talk");
    h.asr().open();

    await waitFor(() => sent(h, "sleep") === 1, "the sleep");
    assert.equal(h.asr().closes, 1);
  });

  // What the phone's tap to talk reads (capabilities/talk.ts) to say
  // "listening" under the button, and to stop saying it.
  it("reads as listening from the wake to the sleep, and not after a close", async () => {
    const h = await onWake({ cfg: wakeConfig(20) });
    assert.equal(h.session.wakesOnDemand, true);
    assert.equal(h.session.listening, false, "asleep from hello");

    h.session.wake("phone_tap");
    assert.equal(h.session.listening, true, "from the moment it is asked, before the socket opens");
    h.asr().open();

    await waitFor(() => sent(h, "sleep") === 1, "the sleep");
    assert.equal(h.session.listening, false);

    h.session.wake("phone_tap");
    assert.equal(h.session.listening, true);
    h.session.close("test");
    assert.equal(h.session.listening, false, "a closed session hears nothing, whatever its socket");
  });

  it("is not an outage: no reopen, no degradation, no failover", async () => {
    const h = await onWake({ cfg: wakeConfig(20) });
    h.session.wake("push_to_talk");
    h.asr().open();
    await waitFor(() => sent(h, "sleep") === 1, "the sleep");

    // The socket we closed reports that it closed. That is the one we asked for.
    h.asr().dropSocket(1000);
    await pause(30);

    assert.equal(h.asrs.length, 1, "a quiet room must not walk the reopen ladder");
    assert.deepEqual(h.session.degraded, []);
    assert.equal(h.session.state.asr_provider, "sarvam");
    assert.equal(
      h.logs.some((l) => l.msg === "asr closed" || l.msg === "reopening asr"),
      false,
    );
  });

  it("drops audio sent after the sleep instead of taking it as a wake", async () => {
    const h = await onWake({ cfg: wakeConfig(20) });
    h.session.wake("push_to_talk");
    h.asr().open();
    await waitFor(() => sent(h, "sleep") === 1, "the sleep");

    // Frames in flight before the device saw `sleep`. If audio woke the
    // session, these would reopen the socket the instant it closed.
    h.session.pushAudio(frame(1));
    assert.equal(h.asrs.length, 1);
    assert.equal(h.asr().sent.length, 0);
  });

  it("wakes again, and says listen again — a wake can cross a sleep on the wire", async () => {
    const h = await onWake({ cfg: wakeConfig(20) });
    h.session.wake("push_to_talk");
    h.asr().open();
    await waitFor(() => sent(h, "sleep") === 1, "the sleep");

    h.session.wake("push_to_talk");

    assert.equal(h.asrs.length, 2);
    assert.equal(sent(h, "listen"), 2);
  });

  it("does not sleep in the middle of a turn, and counts from the end of the reply", async () => {
    const h = await onWake({ cfg: wakeConfig(20) });
    h.session.wake("push_to_talk");
    h.asr().open();
    h.llm.script.push(says("Namaste, kaise hain aap?"));
    h.asr().utterance("namaste");
    await settle();
    assert.equal(h.session.phase, "speaking");

    await pause(80);
    assert.equal(sent(h, "sleep"), 0, "slept while the reply was still playing");

    h.tts().emitDone();
    await waitFor(() => sent(h, "sleep") === 1, "the sleep after the reply");
  });

  it("counts from when the reply has PLAYED, not from when Bulbul finished it", async () => {
    // Bulbul sends a reply's audio several times faster than it plays. Counted
    // from its `done`, the quiet time runs out under the question it is
    // supposed to leave room to answer.
    const h = await onWake({ cfg: wakeConfig(50) });
    h.session.wake("push_to_talk");
    h.asr().open();
    h.llm.script.push(says("Namaste, kaise hain aap?"));
    h.asr().utterance("namaste");
    await settle();

    h.tts().emit("audio", Buffer.alloc((wakeConfig().audio.ttsSampleRate * 2 * 300) / 1000));
    h.tts().emitDone();
    await pause(200);
    assert.equal(sent(h, "sleep"), 0, "asleep with the question still playing");

    await waitFor(() => sent(h, "sleep") === 1, "the sleep once the question was heard");
  });

  it("does not sleep while music plays, so stop is still heard without a wake", async () => {
    const tools = new ToolRegistry();
    tools.register({
      name: "play_test_media",
      description: "starts something playing, for this test only",
      parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
      handler: async (_args, ctx) => {
        ctx.host.playMedia({
          source: "radio",
          title: "Vividh Bharati",
          language: "hi-IN",
          urls: ["https://example.invalid/stream"],
        });
        return { ok: true };
      },
    });
    const h = await onWake({ cfg: wakeConfig(20), tools });
    h.session.wake("push_to_talk");
    h.asr().open();
    h.llm.script.push(callsTool("play_test_media"), says("Chaliye."));
    h.asr().utterance("gaana bajao");
    await settle();
    h.tts().emitDone();
    assert.equal(h.session.mediaPlaying, true);

    await pause(80);
    assert.equal(sent(h, "sleep"), 0, "slept with the radio on — 'band karo' would need a wake");

    h.session.mediaEnded();
    await waitFor(() => sent(h, "sleep") === 1, "the sleep once the music ended");
  });
});

// The phone's stop (capabilities/talk.ts). A microphone somebody turned off
// goes off then, not at the next quiet pause, and stays off until something
// opens it again on purpose.
describe("listening — stopped from the phone", () => {
  it("closes the ear at once, without waiting for a quiet pause", async () => {
    const h = await onWake(); // a minute's quiet time: only the stop can close it here
    h.session.wake("phone_tap");
    h.asr().open();

    h.session.sleep("phone_tap");

    assert.equal(sent(h, "sleep"), 1, "the device is told to stop streaming");
    assert.equal(h.asr().closes, 1);
    assert.equal(h.session.listening, false);
    assert.ok(
      h.logs.some(
        (l) =>
          l.msg === "asr asleep" &&
          l.extra["why"] === "asked" &&
          l.extra["trigger"] === "phone_tap",
      ),
    );
  });

  it("cuts somebody off mid-sentence, because they pressed stop", async () => {
    const h = await onWake();
    h.session.wake("phone_tap");
    h.asr().open();
    h.asr().speechStart();
    h.asr().partial("mujhe yeh batao");

    h.session.sleep("phone_tap");

    assert.equal(sent(h, "sleep"), 1);
    assert.equal(h.session.listening, false);
  });

  it("cancels a reopen, so the ear does not come back a moment after the stop", async () => {
    const h = await onWake();
    h.session.wake("phone_tap");
    h.asr().open();
    h.asr().dropSocket(1006);
    assert.equal(h.session.listening, true, "between reopen attempts still counts as listening");

    h.session.sleep("phone_tap");
    await pause(500);

    assert.equal(h.asrs.length, 1, "no socket reopened after the stop");
    assert.equal(sent(h, "sleep"), 1);
    assert.equal(h.session.listening, false);
  });

  it("does nothing for a device that streams all day, or for an ear already shut", async () => {
    const always = makeSession();
    await always.session.start();
    always.session.sleep("phone_tap");
    assert.equal(always.asr().closes, 0);
    assert.equal(sent(always, "sleep"), 0);

    const h = await onWake();
    h.session.sleep("phone_tap");
    assert.equal(sent(h, "sleep"), 0, "asleep since hello: there is nothing to stop");
  });

  it("is not a mute: a reminder still opens the ear for its answer", async () => {
    const h = await onWake();
    h.session.wake("phone_tap");
    h.asr().open();
    h.session.sleep("phone_tap");

    const result = await h.session.speakProactively(REMINDER);

    assert.equal(result.spoken, true);
    assert.equal(sent(h, "listen"), 2);
    assert.equal(h.session.listening, true);
  });
});

describe("listening — a reminder nobody woke the device for", () => {
  it("is spoken into the sleeping session, and opens the microphone for the answer", async () => {
    const h = await onWake();
    assert.equal(h.asrs.length, 0);

    const result = await h.session.speakProactively(REMINDER);

    assert.equal(result.spoken, true);
    assert.equal(h.asrs.length, 1);
    assert.equal(sent(h, "listen"), 1);
  });

  it("hears the answer as an ordinary turn, with no wake word", async () => {
    const h = await onWake();
    await h.session.speakProactively(REMINDER);
    h.asr().open();
    h.tts().emitDone();

    h.llm.script.push(says("Bahut accha."));
    h.asr().utterance("haan le liya");
    await settle();

    assert.equal(h.llm.rounds, 1);
    assert.equal(h.session.state.turn_no, 1);
  });
});

describe("listening — config", () => {
  it("refuses a quiet time of zero at boot, where it would mean never listening", () => {
    const saved = process.env;
    try {
      process.env = { SARVAM_API_KEY: "k", LISTEN_IDLE_MS: "0" };
      assert.throws(() => loadConfig(), /LISTEN_IDLE_MS/);
    } finally {
      process.env = saved;
    }
  });
});
