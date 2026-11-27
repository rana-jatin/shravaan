import type { SensorService } from "../types/sensors";
import { BASE } from "../backend";
import { userId } from "../identity";
import { createDeviceSensorService } from "./deviceSensorService";
import { mockSensorService } from "./mockSensorService";
import { createPhoneSensorService } from "./phoneSensorService";

/**
 * Which feed the Health tab reads, chosen at build time.
 *
 * `VITE_SENSORS=phone` reads this phone's own motion sensor and battery
 * (phoneSensorService.ts). `VITE_SENSORS=device` reads the companion device's
 * sensors through the voice server (deviceSensorService.ts), as the person
 * `VITE_UID` names. Anything else is the deterministic mock, which stays the
 * default for development: it can show every state by hand from the ⋮ menu,
 * and needs no server and no device.
 *
 * One instance for the life of the page, whichever it is, so remounting the
 * tab does not start the day's count again.
 */
let live: SensorService | null = null;

const CHOSEN = import.meta.env["VITE_SENSORS"] as string | undefined;

export const SENSOR_SOURCE: "phone" | "device" | "mock" =
  CHOSEN === "phone" ? "phone" : CHOSEN === "device" ? "device" : "mock";

export function defaultSensorService(): SensorService {
  if (SENSOR_SOURCE === "mock") return mockSensorService;
  live ??=
    SENSOR_SOURCE === "phone"
      ? createPhoneSensorService()
      : createDeviceSensorService(BASE, userId());
  return live;
}
