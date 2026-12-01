/**
 * The device protocol: what a device and the voice server say to each other
 * on the device WebSocket.
 *
 *   device -> server   binary : linear16 PCM @ ASR_SAMPLE_RATE, mono
 *   device -> server   text   : one `DeviceToServer`, as JSON
 *   server -> device   binary : linear16 PCM @ TTS_SAMPLE_RATE, mono
 *   server -> device   text   : one `ServerToDevice`, as JSON
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THIS FILE IS THE SPEC. The protocol used to exist as a comment at the top of
 * backend/src/server.ts, copied by hand into each client: the laptop client,
 * the dashboard, the phone and the Pi. The copies drifted. Two of them still
 * documented a hello with no `device_token` after the server had started
 * refusing one, and nothing failed until a device was turned away.
 *
 * So the types are here, the server sends and parses through them, and
 * `protocol/fixtures/device/` holds one example of every message. The TS tests
 * parse every fixture, and the Pi's test suite runs every server message
 * through its own dispatcher. A message added here and not handled there fails
 * a test rather than surfacing as a log line on somebody's device.
 *
 * WHY each message behaves as it does is in backend/src/server.ts, next to the
 * code that does it: the uid belongs to the token, waiting for a wake is
 * opt-in, and media is not speech. This file says only what goes on the wire.
 *
 * IMPORTS NOTHING, and is typechecked with no Node types, so a browser can
 * import it as safely as the server does.
 * ─────────────────────────────────────────────────────────────────────────────
 */

// ── device -> server ────────────────────────────────────────────────────────

/** Omitted means `"always"`: a device that streams all day, as every device once did. */
export type ListenMode = "always" | "on_wake";

/** `hello.voice_id`: the device verifies voices, and whether one is enrolled (ADR 0015 §8). */
export type VoiceIdHello = {
  /** A voiceprint is on the device now. */
  enrolled: boolean;
  /** The wake phrase the takes are made of, as the device says it. */
  phrase: string | null;
};

/** What the device sends on `wake`, when it verified anything. */
export type VoiceVerdict = {
  /** The device's own decision, against the operating point it was set to. */
  match: boolean;
  /** Kept for calibration (W-0 item 6). The server does not re-threshold it. */
  score: number;
  /** Which model decided, so two devices' scores are never compared blind. */
  model: string;
};

/** What the device reports while it enrols (`voice_enrolment`). */
export type EnrolmentReport =
  | { status: "take"; n: number; of: number }
  | { status: "done"; takes: number }
  | { status: "failed"; reason: string; takes: number };

export type Hello = {
  type: "hello";
  /** Issued by the safety service at pairing. Required unless the server runs DEV_TRUSTED_UID. */
  device_token?: string;
  /** Believed only under DEV_TRUSTED_UID. Otherwise the token decides who this is. */
  uid?: string;
  /** A previous session to resume, within its idle window. */
  sid?: string;
  locale_hint?: string;
  listen?: ListenMode;
  voice_id?: VoiceIdHello;
  /**
   * `"pcm"`: this device cannot fetch and decode a stream. On `play_media` the
   * server decodes it and sends the audio as binary PCM frames, as it does a
   * spoken reply, and the device may ignore the URLs. Absent: the device
   * fetches `play_media` itself, as every device before this one did.
   */
  media?: "pcm";
};

export type Wake = {
  type: "wake";
  /** "wake_word" | "help_phrase" | "push_to_talk" | "detector_down"; the server treats them alike. */
  trigger?: string;
  phrase?: string;
  voice?: VoiceVerdict;
};

/** Playback finished on the device. */
export type MediaEnded = { type: "media_ended" };

export type VoiceEnrolment = { type: "voice_enrolment" } & EnrolmentReport;

export type VoiceForgotten = { type: "voice_forgotten"; existed: boolean };

/**
 * What the device's own sensors measured just now, sent every few seconds
 * (the ESP32 firmware in esp32/ sends one every two).
 *
 * EVERY FIELD IS OPTIONAL, AND ABSENT MEANS NOT MEASURED, never zero: no finger
 * on the pulse sensor is no heart rate, not a heart rate of 0. A telemetry
 * with no fields at all is still worth sending. It says the device is there
 * and measuring nothing, which is what the phone shows as "connected".
 *
 * The device computes these values itself. Raw PPG samples do not travel. The
 * server keeps them only where the `sensors` capability is configured, and
 * drops them otherwise, the same as any message it does not use.
 */
export type Telemetry = {
  type: "telemetry";
  heart_rate_bpm?: number;
  spo2_percent?: number;
  /** A second pulse sensor's rate, where the device has one. */
  pulse_rate_bpm?: number;
  /** Skin temperature, in °C. */
  temperature_c?: number;
  /** MPU-6050 acceleration in g, device axes. Gravity included: at rest |a| is about 1. */
  accel_x_g?: number;
  accel_y_g?: number;
  accel_z_g?: number;
  /** MPU-6050 angular rate in degrees per second. */
  gyro_x_dps?: number;
  gyro_y_dps?: number;
  gyro_z_dps?: number;
};

/** The MPU-6050's six channels, as they travel in `telemetry`. */
export const MOTION_FIELDS = [
  "accel_x_g",
  "accel_y_g",
  "accel_z_g",
  "gyro_x_dps",
  "gyro_y_dps",
  "gyro_z_dps",
] as const;

/**
 * Every frame the motion sensor sampled, for the fall model. The ESP32 sends a
 * batch every quarter second while it is connected, whether or not its
 * microphone is open.
 *
 * `telemetry` carries one motion sample every two seconds, which says where the
 * device is pointing and is nowhere near enough to see a fall: the SisFall
 * model reads two-second windows of an unbroken 200 Hz stream. So the stream
 * travels on its own, and only where a device has one to send.
 *
 * THE BYTES ARE THE CHIP'S OWN FIFO FRAMES, not numbers formatted from them:
 * `MOTION_FRAME_BYTES` each, ax ay az gx gy gz as big-endian int16, at ±16 g
 * (2048 LSB per g) and ±2000 °/s (16.4 LSB per °/s), the ranges the model was
 * trained at. The fall service decodes them with the function the Pi decodes
 * its own FIFO with (pi/pi_client/sensors/imu.py `decode_fifo`), so the two
 * devices cannot come to disagree about what a frame says.
 *
 * `seq` numbers frames within one unbroken stream. The device starts again at
 * 0 whenever it lost samples (its FIFO overflowed, or it fell behind sending),
 * so a receiver that is handed a `seq` other than the one it expected knows the
 * stream has a hole in it. The detector then starts again, rather than scoring
 * a window across the hole: a window that spans one is a signal nobody
 * recorded.
 */
export type Motion = {
  type: "motion";
  /** The first frame's index in the device's current stream. */
  seq: number;
  /** What the chip samples at. The fall model takes 200 and nothing else. */
  hz: number;
  /** Base64 of whole frames: at least one, at most `MAX_MOTION_FRAMES`. */
  frames: string;
};

/** ax ay az gx gy gz, two bytes each: the MPU-6050's FIFO frame with temperature left out. */
export const MOTION_FRAME_BYTES = 12;
/** Two seconds at 200 Hz, which is as far as the ESP32 lets itself fall behind. */
export const MAX_MOTION_FRAMES = 400;

/**
 * How many frames a `motion` message's `frames` holds, or `null` unless it is
 * base64 of a whole number of them, within bounds. Twelve bytes are exactly
 * sixteen base64 characters, so whole frames never carry padding.
 */
export function motionFrameCount(frames: string): number | null {
  const chars = (MOTION_FRAME_BYTES / 3) * 4;
  // The length first, so a megabyte of junk never reaches the pattern.
  if (frames.length === 0 || frames.length % chars !== 0) return null;
  if (frames.length > MAX_MOTION_FRAMES * chars) return null;
  return /^[A-Za-z0-9+/]+$/.test(frames) ? frames.length / chars : null;
}

export type DeviceToServer =
  Hello | Wake | MediaEnded | VoiceEnrolment | VoiceForgotten | Telemetry | Motion;

// ── server -> device ────────────────────────────────────────────────────────

/** The session is open. A device keeps `sid` to resume with. */
export type Ready = { type: "ready"; sid: string };

/** Nothing left to say it with: the device shows or plays `key` itself. */
export type Notice = { type: "notice"; key: string; language: string };

/** Barge-in. Drop buffered playback NOW. */
export type ClearAudio = { type: "clear_audio" };

/**
 * The session is over. Also the answer to a refused hello, with
 * `"unauthorized"` or `"auth_unavailable"`.
 */
export type SessionClosed = { type: "session_closed"; reason: string };

/** What to play. The DEVICE fetches it; the server never touches those bytes. */
export type MediaSource =
  | {
      source: "radio";
      title: string;
      language: string;
      /** Best first. Stations rot, so the device tries the next. */
      urls: string[];
    }
  | { source: "youtube"; title: string; artist: string | null; video_id: string };

/** `volume` is 0-100, applied when the stream starts (MUSIC_VOLUME). */
export type PlayMedia = { type: "play_media"; volume: number } & MediaSource;

export type StopMedia = { type: "stop_media" };

/** 0-100. */
export type SetMediaVolume = { type: "set_media_volume"; volume: number };

/** Stream the microphone. */
export type Listen = { type: "listen" };

/** Stop streaming it. */
export type Sleep = { type: "sleep" };

/** Learn the voice from the next `takes` wake phrases. */
export type EnrolVoice = { type: "enrol_voice"; takes: number };

/** Delete the voiceprint. */
export type ForgetVoice = { type: "forget_voice" };

export type ServerToDevice =
  | Ready
  | Notice
  | ClearAudio
  | SessionClosed
  | PlayMedia
  | StopMedia
  | SetMediaVolume
  | Listen
  | Sleep
  | EnrolVoice
  | ForgetVoice;

// ── every type, by name ─────────────────────────────────────────────────────

// Records rather than arrays, so leaving a member of the union out is a
// compile error instead of a fixture nobody wrote.
const DEVICE_TYPES: Record<DeviceToServer["type"], true> = {
  hello: true,
  wake: true,
  media_ended: true,
  voice_enrolment: true,
  voice_forgotten: true,
  telemetry: true,
  motion: true,
};

const SERVER_TYPES: Record<ServerToDevice["type"], true> = {
  ready: true,
  notice: true,
  clear_audio: true,
  session_closed: true,
  play_media: true,
  stop_media: true,
  set_media_volume: true,
  listen: true,
  sleep: true,
  enrol_voice: true,
  forget_voice: true,
};

export const DEVICE_TO_SERVER_TYPES = Object.keys(DEVICE_TYPES) as DeviceToServer["type"][];
export const SERVER_TO_DEVICE_TYPES = Object.keys(SERVER_TYPES) as ServerToDevice["type"][];

// ── parsing ─────────────────────────────────────────────────────────────────

/**
 * A parse that failed is DATA, not an exception: a device sending something
 * this server does not understand is an ordinary event, and the caller decides
 * whether it is worth a log line.
 */
export type Parsed<T> =
  | { ok: true; message: T }
  | {
      ok: false;
      reason: "not_an_object" | "unknown_type" | "malformed";
      /** The `type` it claimed, when it claimed a string one. */
      type?: string;
    };

type Obj = Record<string, unknown>;

function isObj(raw: unknown): raw is Obj {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

const isString = (v: unknown): v is string => typeof v === "string";
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * The wire shape, checked. ANYTHING MALFORMED IS NO VERDICT AT ALL, never a
 * non-match: a device that sends garbage has told us nothing about who is
 * speaking, and reading garbage as "not them" would withhold the person's own
 * confirmation because of a bug.
 */
export function parseVoiceVerdict(raw: unknown): VoiceVerdict | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const { match, score, model } = r;
  if (typeof match !== "boolean") return null;
  if (typeof score !== "number" || !Number.isFinite(score)) return null;
  if (typeof model !== "string" || model.trim() === "") return null;
  // Bounded: it is logged, and a device is not trusted to keep it short.
  return { match, score, model: model.trim().slice(0, 64) };
}

/**
 * `hello.voice_id`: a device that can verify says so, and whether it has a
 * voiceprint. Anything malformed is a device that does not verify, and the
 * enrolment tools are then never offered, which is the safe way to be wrong.
 */
export function parseVoiceIdHello(raw: unknown): VoiceIdHello | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { enrolled, phrase } = raw as Record<string, unknown>;
  if (typeof enrolled !== "boolean") return null;
  return {
    enrolled,
    phrase: typeof phrase === "string" && phrase.trim() !== "" ? phrase.trim().slice(0, 64) : null,
  };
}

export function parseEnrolmentReport(raw: Record<string, unknown>): EnrolmentReport | null {
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  switch (raw["status"]) {
    case "take":
      return { status: "take", n: num(raw["n"]), of: num(raw["of"]) };
    case "done":
      return { status: "done", takes: num(raw["takes"]) };
    case "failed":
      return {
        status: "failed",
        reason: typeof raw["reason"] === "string" ? raw["reason"].slice(0, 64) : "unknown",
        takes: num(raw["takes"]),
      };
    default:
      return null;
  }
}

/**
 * One control frame from a device, already `JSON.parse`d.
 *
 * LENIENT FIELD BY FIELD, the way the server has always read a frame: a field
 * of the wrong type is dropped and the rest of the message stands. A `listen`
 * of anything but the two values is a device that streams all day. A `voice`
 * that is not a verdict is no verdict. Only a message that cannot mean
 * anything, such as a `voice_enrolment` with no status this protocol has, is
 * `malformed`.
 *
 * Fields a device sends that are not in the types (the Pi adds `weakest_take`
 * and `verifies`) are dropped here, not refused.
 */
export function parseDeviceMessage(raw: unknown): Parsed<DeviceToServer> {
  if (!isObj(raw)) return { ok: false, reason: "not_an_object" };
  const type = raw["type"];
  switch (type) {
    case "hello": {
      const hello: Hello = { type: "hello" };
      if (isString(raw["device_token"])) hello.device_token = raw["device_token"];
      if (isString(raw["uid"])) hello.uid = raw["uid"];
      if (isString(raw["sid"])) hello.sid = raw["sid"];
      if (isString(raw["locale_hint"])) hello.locale_hint = raw["locale_hint"];
      if (raw["listen"] === "on_wake" || raw["listen"] === "always") hello.listen = raw["listen"];
      if (raw["media"] === "pcm") hello.media = "pcm";
      const voiceId = parseVoiceIdHello(raw["voice_id"]);
      if (voiceId) hello.voice_id = voiceId;
      return { ok: true, message: hello };
    }
    case "wake": {
      const wake: Wake = { type: "wake" };
      if (isString(raw["trigger"])) wake.trigger = raw["trigger"];
      if (isString(raw["phrase"])) wake.phrase = raw["phrase"];
      const voice = parseVoiceVerdict(raw["voice"]);
      if (voice) wake.voice = voice;
      return { ok: true, message: wake };
    }
    case "media_ended":
      return { ok: true, message: { type: "media_ended" } };
    case "voice_enrolment": {
      const report = parseEnrolmentReport(raw);
      return report
        ? { ok: true, message: { type: "voice_enrolment", ...report } }
        : { ok: false, reason: "malformed", type };
    }
    case "voice_forgotten":
      return { ok: true, message: { type: "voice_forgotten", existed: raw["existed"] === true } };
    case "telemetry": {
      // Field by field, like a hello: a value that is not a finite number is
      // dropped and the rest stand. Whether a number is one a person could
      // have is the server's question, not the parser's.
      const telemetry: Telemetry = { type: "telemetry" };
      if (isNumber(raw["heart_rate_bpm"])) telemetry.heart_rate_bpm = raw["heart_rate_bpm"];
      if (isNumber(raw["spo2_percent"])) telemetry.spo2_percent = raw["spo2_percent"];
      if (isNumber(raw["pulse_rate_bpm"])) telemetry.pulse_rate_bpm = raw["pulse_rate_bpm"];
      if (isNumber(raw["temperature_c"])) telemetry.temperature_c = raw["temperature_c"];
      for (const key of MOTION_FIELDS) {
        const value = raw[key];
        if (isNumber(value)) telemetry[key] = value;
      }
      return { ok: true, message: telemetry };
    }
    case "motion": {
      // NOT field by field, unlike telemetry: no part of a batch means
      // anything without the rest. Frames with no `seq` cannot be placed in
      // the stream, and frames that are not whole would misalign every
      // sample after them.
      const { seq, hz, frames } = raw;
      if (!isNumber(seq) || !Number.isSafeInteger(seq) || seq < 0) {
        return { ok: false, reason: "malformed", type };
      }
      if (!isNumber(hz) || hz <= 0) return { ok: false, reason: "malformed", type };
      if (!isString(frames) || motionFrameCount(frames) === null) {
        return { ok: false, reason: "malformed", type };
      }
      return { ok: true, message: { type: "motion", seq, hz, frames } };
    }
    default:
      return isString(type)
        ? { ok: false, reason: "unknown_type", type }
        : { ok: false, reason: "unknown_type" };
  }
}

/**
 * One control frame from the server, already `JSON.parse`d, for a client.
 *
 * STRICT, unlike `parseDeviceMessage`: the server is the one writer, so a
 * required field that is missing means a server and a client that disagree
 * about the protocol, and that should be loud rather than papered over.
 */
export function parseServerMessage(raw: unknown): Parsed<ServerToDevice> {
  if (!isObj(raw)) return { ok: false, reason: "not_an_object" };
  const type = raw["type"];
  const bad = (): Parsed<ServerToDevice> =>
    isString(type) ? { ok: false, reason: "malformed", type } : { ok: false, reason: "malformed" };

  switch (type) {
    case "ready":
      return isString(raw["sid"]) ? { ok: true, message: { type, sid: raw["sid"] } } : bad();
    case "notice":
      return isString(raw["key"]) && isString(raw["language"])
        ? { ok: true, message: { type, key: raw["key"], language: raw["language"] } }
        : bad();
    case "session_closed":
      return isString(raw["reason"])
        ? { ok: true, message: { type, reason: raw["reason"] } }
        : bad();
    case "play_media": {
      const { volume, source, title } = raw;
      if (!isNumber(volume) || !isString(title)) return bad();
      if (source === "radio") {
        const { language, urls } = raw;
        if (!isString(language) || !Array.isArray(urls) || !urls.every(isString)) return bad();
        return { ok: true, message: { type, volume, source, title, language, urls } };
      }
      if (source === "youtube") {
        const { artist, video_id } = raw;
        if (!(artist === null || isString(artist)) || !isString(video_id)) return bad();
        return { ok: true, message: { type, volume, source, title, artist, video_id } };
      }
      return bad();
    }
    case "set_media_volume":
      return isNumber(raw["volume"])
        ? { ok: true, message: { type, volume: raw["volume"] } }
        : bad();
    case "enrol_voice":
      return isNumber(raw["takes"]) ? { ok: true, message: { type, takes: raw["takes"] } } : bad();
    case "clear_audio":
    case "stop_media":
    case "listen":
    case "sleep":
    case "forget_voice":
      return { ok: true, message: { type } };
    default:
      return isString(type)
        ? { ok: false, reason: "unknown_type", type }
        : { ok: false, reason: "unknown_type" };
  }
}
