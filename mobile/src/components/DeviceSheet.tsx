import { useEffect, useRef } from "react";
import { useTheme } from "../theme/ThemeContext";
import { motion, numeric, radius, space, typography } from "../theme/theme";
import { Button, IconBadge, KeyValueRow, StatusDot, visuallyHidden } from "./primitives";
import { CompanionDeviceIcon, InfoIcon, PhoneIcon } from "./icons";
import { relativeTime } from "../services/format";
import type { Availability, ConnectionState, SensorSource } from "../types/sensors";

/**
 * Everything about the band, behind one tap on the header chip.
 *
 * WHY THIS EXISTS, AND WHAT IT DELETED. The dashboard used to end with two cards
 * nobody scrolls to on a good day: a device card ("Wearable connected, last
 * synced just now") and a data-sources list. Both answer real questions — is it
 * talking, and where did this number come from — but neither is a question
 * anybody asks while they are looking at their heart rate. Kept inline they cost
 * two cards of vertical space on every visit to buy an answer wanted on perhaps
 * one visit in twenty. Moved in here they cost a chip in the header (brief §10,
 * §21), and the answer is one tap from anywhere on the screen because the chip
 * does not scroll away.
 *
 * THE DISCONNECTED CASE IS NOT HIDDEN BY THIS. A band that has stopped talking
 * still puts its own card at the top of the dashboard, above the readings,
 * because then the state IS the most useful thing on the screen. What moved in
 * here is the housekeeping, not the alarm.
 *
 * IT NAMES ITS SOURCE, IN WORDS. Three feeds reach this sheet and each is
 * described as what it is: "Sample device" (the mock — made-up readings, said
 * plainly), "This phone" (steps from its motion sensor, and nothing it cannot
 * measure), or "Companion device" (the device in the room, through the server).
 * The phone is never shown as measuring SpO₂ or temperature: those rows say it
 * needs a wearable.
 *
 * IT IS A DIALOG, PROPERLY. `role="dialog"` with `aria-modal`, focus moved in on
 * open and returned to the chip on close, Escape and the scrim both dismiss. A
 * sheet that leaves a screen reader loose in the dashboard it is covering is
 * worse than the two cards it replaced.
 */

const SOURCES = [
  { label: "Heart rate", key: "always" },
  { label: "SpO₂", key: "always" },
  { label: "Pulse", key: "always" },
  { label: "Temperature", key: "temperature" },
  { label: "Steps", key: "steps" },
  { label: "Sleep", key: "sleep" },
] as const;

export function DeviceSheet({
  status,
  lastSyncedAt,
  batteryPercent,
  now,
  availability,
  source = "band",
  scripted = false,
  busy,
  onReconnect,
  onSync,
  onClose,
}: {
  status: ConnectionState;
  lastSyncedAt: number | null;
  /** Absent when the band reports none. The row disappears; it never shows 0%. */
  batteryPercent: number | undefined;
  now: number;
  availability: Availability;
  /**
   * A phone is described as itself: its own battery, steps from its own motion
   * sensor, and every other reading named as needing a wearable.
   */
  source?: SensorSource;
  /** The mock: its readings are made up, and the sheet says so. */
  scripted?: boolean;
  /** A sync or reconnect is in flight, so both actions report it and neither fires twice. */
  busy: boolean;
  onReconnect: () => void;
  onSync: () => void;
  onClose: () => void;
}) {
  const { colors, mode } = useTheme();
  const panel = useRef<HTMLDivElement>(null);
  const restoreTo = useRef<Element | null>(null);

  useEffect(() => {
    restoreTo.current = document.activeElement;
    panel.current?.querySelector<HTMLElement>("button")?.focus();

    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      // Back to the chip that opened it, not to the top of the document.
      if (restoreTo.current instanceof HTMLElement) restoreTo.current.focus();
    };
  }, [onClose]);

  const phone = source === "phone";
  const copy = phone ? phoneCopy(status, lastSyncedAt, now) : deviceCopy(status, lastSyncedAt, now);
  const paired = status !== "no-device";

  return (
    <>
      <button
        type="button"
        aria-label="Close device details"
        onClick={onClose}
        style={{
          position: "fixed",
          inset: 0,
          zIndex: 30,
          background: colors.scrim,
          border: "none",
          cursor: "default",
          animation: `sensor-fade-in ${motion.base}ms linear both`,
        }}
      />

      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={phone ? "This phone" : scripted ? "Sample device" : "Companion device"}
        data-motion="enter"
        style={{
          position: "fixed",
          left: 0,
          right: 0,
          bottom: 0,
          zIndex: 31,
          maxWidth: 520,
          margin: "0 auto",
          maxHeight: "82dvh",
          overflowY: "auto",
          overscrollBehavior: "contain",
          background: colors.cardRaised,
          borderTop: `1px solid ${colors.border}`,
          borderTopLeftRadius: radius.xl,
          borderTopRightRadius: radius.xl,
          padding: `${space.x1_5}px ${space.x2}px calc(${space.x3}px + env(safe-area-inset-bottom, 0px))`,
          // Lift is what separates the sheet from the page in both themes, but a
          // navy shadow on the cream page reads as a smudge, so light gets a
          // warm, softer one.
          boxShadow:
            mode === "light"
              ? "0 -8px 32px rgba(64, 52, 32, 0.12)"
              : "0 -8px 40px rgba(2, 6, 23, 0.4)",
          animation: `sensor-sheet-in ${motion.slow}ms ${motion.standard} both`,
        }}
      >
        {/* The grab handle. Decorative: the dialog role and the Done button do
            the real work, and there is no drag gesture behind it to imply. */}
        <div
          aria-hidden="true"
          style={{
            width: 44,
            height: 5,
            borderRadius: radius.pill,
            background: colors.borderStrong,
            margin: `0 auto ${space.x2}px`,
          }}
        />

        <div style={{ display: "flex", alignItems: "center", gap: space.x1_5 }}>
          <IconBadge tint={scripted ? "lavender" : phone ? "peach" : "mint"} size={56}>
            {scripted ? (
              <InfoIcon size={28} />
            ) : phone ? (
              <PhoneIcon size={28} />
            ) : (
              <CompanionDeviceIcon size={28} />
            )}
          </IconBadge>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2 style={{ ...typography.section, margin: 0, color: colors.text }}>
              {phone ? "This phone" : scripted ? "Sample device" : "Companion device"}
            </h2>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: space.half + 2,
                ...typography.label,
                fontWeight: 500,
                color: colors.textMuted,
                marginTop: 2,
              }}
            >
              <StatusDot
                colour={
                  status === "connected"
                    ? colors.live
                    : status === "no-device"
                      ? colors.notice
                      : colors.textFaint
                }
                pulse={status === "connected"}
              />
              {copy.title}
            </div>
          </div>
        </div>

        <p
          style={{
            ...typography.body,
            color: colors.text,
            margin: `${space.x2}px 0 0`,
            padding: space.x1_5,
            borderRadius: radius.md,
            background: colors.cardSunken,
          }}
        >
          {scripted
            ? "No real device is connected. The readings on this page are made up, so you can see how it works."
            : phone
              ? "This phone counts your steps with its motion sensor while this page is open. It has no sensor for heart rate, oxygen or temperature."
              : "Your companion device measures these readings and sends them here through the server."}
        </p>

        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 2,
            marginTop: space.x2,
            paddingTop: space.x1,
            borderTop: `1px solid ${colors.border}`,
          }}
        >
          <KeyValueRow
            label="Last synced"
            value={<span style={numeric}>{relativeTime(lastSyncedAt, now)}</span>}
          />
          {/* Absent rather than zero: a band that reports no charge has no row,
              because "0%" is a flat battery and not a missing field. */}
          {batteryPercent !== undefined && (
            <KeyValueRow label="Battery" value={<span style={numeric}>{batteryPercent}%</span>} />
          )}
          <KeyValueRow
            label="Sync"
            value={
              phone
                ? paired
                  ? "Live, while this page is open"
                  : "Off"
                : paired
                  ? "Automatic"
                  : "Not syncing"
            }
          />
        </div>

        <div style={{ display: "flex", gap: space.x1, marginTop: space.x2 }}>
          {phone ? (
            (status === "disconnected" || status === "no-device") && (
              <Button
                variant="accent"
                onPress={onReconnect}
                loading={busy}
                loadingLabel="Asking…"
                label={status === "no-device" ? "Allow motion" : "Try again"}
                hint="Lets this page read the phone's motion sensor to count steps"
              >
                {status === "no-device" ? "Allow motion" : "Try again"}
              </Button>
            )
          ) : status === "disconnected" || status === "no-device" ? (
            <Button
              variant="accent"
              onPress={onReconnect}
              loading={busy}
              loadingLabel={status === "no-device" ? "Checking…" : "Connecting…"}
              // Not "Pair": pairing is not part of this preview, and a Pair
              // button that did nothing was the one dead control on the demo.
              // What this does is look again for a device that has connected.
              label={status === "no-device" ? "Check for a device" : "Reconnect device"}
              hint={
                status === "no-device"
                  ? "Looks again for a device that has connected"
                  : "Tries to reach your device again"
              }
            >
              {status === "no-device" ? "Check again" : "Reconnect"}
            </Button>
          ) : (
            <Button
              onPress={onSync}
              loading={busy}
              loadingLabel="Syncing…"
              label="Sync now"
              hint="Fetches the latest readings from your device"
            >
              Sync now
            </Button>
          )}
          <Button onPress={onClose} label="Close device details" hint="Returns to the dashboard">
            Done
          </Button>
        </div>

        <h3
          style={{
            ...typography.label,
            color: colors.textMuted,
            margin: `${space.x3}px 0 ${space.x1}px`,
          }}
        >
          Where each reading comes from
        </h3>
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 2,
            paddingTop: space.x1,
            borderTop: `1px solid ${colors.border}`,
          }}
        >
          {SOURCES.map((row) => {
            if (phone) {
              const counts = row.label === "Steps" && paired;
              return (
                <KeyValueRow
                  key={row.label}
                  label={row.label}
                  value={
                    <span style={{ color: counts ? colors.text : colors.textFaint }}>
                      {row.label !== "Steps"
                        ? "Needs a wearable"
                        : counts
                          ? "This phone"
                          : "Not available"}
                    </span>
                  }
                />
              );
            }
            const available =
              paired &&
              (row.key === "always" ||
                (row.key === "temperature"
                  ? availability.temperature
                  : row.key === "steps"
                    ? availability.steps
                    : availability.sleep));
            return (
              <KeyValueRow
                key={row.label}
                label={row.label}
                value={
                  <span style={{ color: available ? colors.text : colors.textFaint }}>
                    {!available
                      ? "Not available"
                      : scripted
                        ? "Sample (made up)"
                        : "Companion device"}
                  </span>
                }
              />
            );
          })}
        </div>

        <p style={{ ...typography.caption, color: colors.textFaint, margin: `${space.x2}px 0 0` }}>
          {phone
            ? "Steps are estimated from this phone's motion sensor while the app is open, so they are not a pedometer's count. A phone has no sensor for the other readings."
            : scripted
              ? "Sample readings are generated on this phone. They are nobody's measurements."
              : "These are sensor measurements, not clinical ones."}
        </p>

        <span style={visuallyHidden}>{copy.detail}</span>
      </div>
    </>
  );
}

function phoneCopy(
  status: ConnectionState,
  lastSyncedAt: number | null,
  now: number,
): { title: string; detail: string } {
  switch (status) {
    case "connected":
      return { title: "Counting steps", detail: `Last reading ${relativeTime(lastSyncedAt, now)}` };
    case "syncing":
      return { title: "Starting", detail: "This takes a moment" };
    case "disconnected":
      return { title: "Paused", detail: `Last reading ${relativeTime(lastSyncedAt, now)}` };
    case "no-device":
      return { title: "Motion not available", detail: "Allow motion to count steps" };
  }
}

function deviceCopy(
  status: ConnectionState,
  lastSyncedAt: number | null,
  now: number,
): { title: string; detail: string } {
  switch (status) {
    case "connected":
      return { title: "Connected", detail: `Last synced ${relativeTime(lastSyncedAt, now)}` };
    case "syncing":
      return { title: "Syncing", detail: "This takes a moment" };
    case "disconnected":
      return { title: "Not connected", detail: `Last synced ${relativeTime(lastSyncedAt, now)}` };
    case "no-device":
      return { title: "No device connected", detail: "Readings appear once a device is connected" };
  }
}
