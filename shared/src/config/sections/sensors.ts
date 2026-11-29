/**
 * The device's own sensors: what a device reports on `telemetry`, kept so the
 * phone's Health tab can show it, and the `motion` stream the fall model reads.
 *
 * One part of `Config`. See ../env.ts for how the sections are put
 * together, and in what order.
 */

import { opt } from "../read.ts";

export function sensorsSection() {
  const enabled = opt("DEVICE_SENSORS_ENABLED", "false") === "true";
  // RENAMED, AND REFUSED RATHER THAN IGNORED. The readings used to be rendered
  // into every voice prompt; they are now a tool the model calls when asked
  // (ADR 0016). An .env still saying the old name =true would otherwise boot
  // with the feature silently off. `=false`, which every copy of the old
  // .env.example says, already means what the new default means.
  if (opt("DEVICE_SENSORS_IN_PROMPT", "false") === "true") {
    throw new Error(
      "DEVICE_SENSORS_IN_PROMPT was renamed DEVICE_SENSORS_TOOL — the readings are now a " +
        "tool the voice model calls when asked, not part of every prompt (docs/adr/0016).",
    );
  }
  const toolEnabled = opt("DEVICE_SENSORS_TOOL", "false") === "true";
  if (toolEnabled && !enabled) {
    throw new Error(
      "DEVICE_SENSORS_TOOL=true requires DEVICE_SENSORS_ENABLED=true — " +
        "the device_readings tool reads the in-process device-sensor store.",
    );
  }
  const fallUrl = fallDetectorUrl(opt("FALL_DETECTOR_URL", ""));
  const fallToken = fallDetectorToken(opt("FALL_DETECTOR_TOKEN", ""), fallUrl);
  const fallLogPath = opt("FALL_LOG_PATH", "");
  // Refused rather than ignored: set alone, it reads as "falls are being
  // saved" in an .env that detects none.
  if (fallLogPath !== "" && fallUrl === null) {
    throw new Error(
      "FALL_LOG_PATH requires FALL_DETECTOR_URL — the file keeps the falls that service finds.",
    );
  }

  return {
    /**
     * Keep what a device's sensors report, and serve it back at
     * `GET /api/cap/sensors/readings` to whoever the device socket would
     * admit as the same person.
     *
     * OFF BY DEFAULT, because turning it on makes this server hold somebody's
     * heart rate. It holds it IN THE PROCESS, for 24 hours, and a restart
     * forgets it. Nothing here judges a reading or tells anybody about one.
     * The readings do not reach the safety service, so its anomaly bands and
     * its alerts never see them (ai/src/capabilities/sensors.ts). The voice
     * model can ask for the newest of them only under the separate,
     * off-by-default `toolEnabled` (ai/src/tools/device-sensors.ts).
     */
    deviceSensors: {
      enabled,
      toolEnabled,
    },
    /**
     * Where the fall model runs for a device that cannot run it itself:
     * `python -m pi_client.fall.serve`, normally on this machine. A device's
     * `motion` stream is forwarded there (ai/src/capabilities/fall.ts).
     *
     * UNSET MEANS NO FALL DETECTION for those devices, and `motion` is dropped
     * like any other message nobody uses. Independent of DEVICE_SENSORS_ENABLED.
     */
    fallDetector: {
      url: fallUrl,
      /**
       * The secret the fall service checks, sent as `Authorization: Bearer`.
       * Needed when that service is on an address strangers can reach (a public
       * Render web service): it has no login of its own, and it can be told to
       * raise its threshold. The SAME value is set there, under the same name.
       * NULL: the service is on this machine or a private network, as before.
       */
      token: fallToken,
      /**
       * A JSON Lines file each fall is appended to, read back at boot
       * (ai/src/store/fall-journal.ts). Relative to the server's working
       * directory, which is backend/ under `npm run dev`. NULL MEANS THE
       * PROCESS ONLY: a day of falls, which a restart forgets. Not checked
       * here: whether the path can be written is learned by trying, at boot.
       */
      logPath: fallLogPath === "" ? null : fallLogPath,
    },
  };
}

/** The same floor as pi/pi_client/fall/serve.py's MIN_TOKEN_CHARS: `openssl rand -hex 24`. */
const MIN_FALL_TOKEN_CHARS = 24;

function fallDetectorToken(raw: string, url: string | null): string | null {
  if (raw === "") return null;
  // Refused rather than ignored: set alone it reads as "the detector is
  // protected" in an .env that has no detector.
  if (url === null) throw new Error("FALL_DETECTOR_TOKEN requires FALL_DETECTOR_URL.");
  if (raw.length < MIN_FALL_TOKEN_CHARS) {
    throw new Error(
      `FALL_DETECTOR_TOKEN must be at least ${MIN_FALL_TOKEN_CHARS} characters (openssl rand -hex 24).`,
    );
  }
  const { protocol, hostname } = new URL(url);
  const local = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
  if (protocol === "http:" && !local) {
    // A secret sent in the clear across a network is a secret sent to anybody on it.
    throw new Error(
      "FALL_DETECTOR_TOKEN would be sent over plain http:// to another machine: use an https:// FALL_DETECTOR_URL.",
    );
  }
  return raw;
}

/** Checked at boot, so a typo fails here and not as a log line every quarter second. */
function fallDetectorUrl(raw: string): string | null {
  if (raw === "") return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`FALL_DETECTOR_URL must be a URL like http://127.0.0.1:8790, got "${raw}"`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`FALL_DETECTOR_URL must be http:// or https://, got "${raw}"`);
  }
  return raw.replace(/\/+$/, "");
}
