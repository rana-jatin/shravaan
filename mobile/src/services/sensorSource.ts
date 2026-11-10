import type { SensorService } from "../types/sensors";
import { mockSensorService } from "./mockSensorService";
import { createPhoneSensorService } from "./phoneSensorService";

/**
 * Which feed the Health tab reads, chosen at build time.
 *
 * `VITE_SENSORS=phone` reads this phone's own motion sensor and battery
 * (phoneSensorService.ts). Anything else is the deterministic mock, which stays
 * the default for development: it can show every state by hand from the ⋮
 * menu, and a desktop browser has no motion sensor to show.
 *
 * One instance for the life of the page, whichever it is, so remounting the
 * tab does not start the day's count again.
 */
let phone: SensorService | null = null;

export const SENSOR_SOURCE: "phone" | "mock" =
  import.meta.env["VITE_SENSORS"] === "phone" ? "phone" : "mock";

export function defaultSensorService(): SensorService {
  if (SENSOR_SOURCE === "mock") return mockSensorService;
  phone ??= createPhoneSensorService();
  return phone;
}
