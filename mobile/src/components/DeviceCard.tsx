import { useTheme } from "../theme/ThemeContext";
import { space, typography } from "../theme/theme";
import { Button, Card, StatusDot } from "./primitives";
import { WatchIcon } from "./icons";
import { relativeTime } from "../services/format";
import type { ConnectionState } from "../types/sensors";

/**
 * The band, when the band is the problem.
 *
 * THIS CARD IS NO LONGER ALWAYS ON THE SCREEN. A connected band's housekeeping —
 * last sync, battery, which metric comes from where — moved into `DeviceSheet`,
 * behind the header chip, because a panel that says "Connected" every day is a
 * panel nobody reads by the third day (brief §10). What is left here is the
 * exception: a band that has stopped talking, or one that was never paired, in
 * which case the dashboard puts this above the readings because the state is
 * then the most useful thing on the screen.
 *
 * The action changes with the state rather than the alarm level: a disconnected
 * band offers Reconnect, an unpaired one offers Pair, and neither gets a red
 * banner, because the ordinary cause of both is a charger.
 *
 * "Pair" is deliberately inert — pairing, forgetting and firmware belong to
 * whatever real integration replaces the mock feed, and a button that opens a
 * screen we have not designed is worse than one that says it is coming.
 */

export function DeviceCard({
  status,
  lastSyncedAt,
  now,
  busy = false,
  onReconnect,
}: {
  status: ConnectionState;
  lastSyncedAt: number | null;
  now: number;
  /** A reconnect is already in flight. The button reports it and will not refire. */
  busy?: boolean;
  onReconnect: () => void;
}) {
  const { colors } = useTheme();
  const copy = deviceCopy(status, lastSyncedAt, now);

  return (
    <Card
      style={{
        display: "flex",
        alignItems: "center",
        gap: space.x1_5,
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: 38,
          height: 38,
          borderRadius: 12,
          background: colors.cardSunken,
          border: `1px solid ${colors.border}`,
          display: "grid",
          placeItems: "center",
          color: colors.textMuted,
          flex: "0 0 auto",
        }}
      >
        <WatchIcon size={19} />
      </span>

      <div style={{ flex: 1, minWidth: 0 }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: space.half + 2,
            ...typography.heading,
            color: colors.text,
          }}
        >
          {status === "connected" && <StatusDot colour={colors.live} />}
          {copy.title}
        </div>
        <div style={{ ...typography.caption, color: colors.textMuted, marginTop: 2 }}>
          {copy.detail}
        </div>
      </div>

      {copy.action !== null && (
        <Button
          variant="accent"
          onPress={copy.action === "Reconnect" ? onReconnect : () => undefined}
          loading={busy}
          loadingLabel="Connecting…"
          label={copy.action === "Reconnect" ? "Reconnect wearable" : copy.action}
          hint={
            copy.action === "Reconnect"
              ? "Tries to reach your band again"
              : "Pairing is not part of this preview"
          }
        >
          {copy.action}
        </Button>
      )}
    </Card>
  );
}

function deviceCopy(
  status: ConnectionState,
  lastSyncedAt: number | null,
  now: number,
): { title: string; detail: string; action: string | null } {
  switch (status) {
    case "connected":
      // Reachable only for the moment between a reconnect landing and the
      // dashboard dropping this card. It says what happened and offers nothing.
      return {
        title: "Wearable connected",
        detail: `Last synced ${relativeTime(lastSyncedAt, now)}`,
        action: null,
      };
    case "syncing":
      return { title: "Syncing with your band", detail: "This takes a moment", action: null };
    case "disconnected":
      return {
        title: "Device disconnected",
        detail: `Last synced ${relativeTime(lastSyncedAt, now)}`,
        action: "Reconnect",
      };
    case "no-device":
      return {
        title: "No device paired",
        detail: "Pair a wearable to start recording",
        action: "Pair",
      };
  }
}
