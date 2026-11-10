import { useEffect, useRef, useState } from "react";
import { useTheme, useThemeMode } from "../theme/ThemeContext";
import { motion, radius, space, typography } from "../theme/theme";
import { Chip, StatusDot, TOUCH_MIN, visuallyHidden } from "./primitives";
import { SyncPill } from "./SyncPill";
import { MoonIcon, MoreIcon, RefreshIcon, SunIcon } from "./icons";
import { greeting, relativeTime, statusCopy } from "../services/format";
import { haptics } from "../services/haptics";
import type { Availability, ConnectionState, SensorSource } from "../types/sensors";

/**
 * The header: who this is, and whether the band is talking.
 *
 * IT COMPRESSES (brief §16). At the top of the scroll it is a large greeting
 * with the connection chip under it. Once the dashboard has moved a little, the
 * greeting shrinks to a single line and the chip moves up beside it, which gives
 * roughly 34px back to the readings — on a small phone that is the difference
 * between seeing the whole hero card and seeing most of it. The two states share
 * every element; only the type scale and the flex direction change, so nothing
 * appears or disappears mid-scroll and there is no reflow to watch.
 *
 * THE CONNECTION STATE IS A CHIP, NOT A CARD. It sits here rather than in the
 * scroll for the reason §10 gives: a permanent panel that says "Connected" every
 * day is a panel that stops being read, and the state is wanted at any scroll
 * position rather than at the bottom of one. Tapping it opens `DeviceSheet`,
 * where the battery, the last sync and the per-metric sources live.
 *
 * THE SYNC PILL IS ANCHORED TO THIS ELEMENT. `SyncPill` positions itself against
 * the header's own box, which is why this is `position: relative` — it has to
 * hang just below the bar without being inside the scrolling content, or it
 * would scroll away from the thing it is reporting on.
 *
 * THE ⋮ MENU IS THE DEMO SURFACE. Disconnected, no-device, a sensor the band
 * does not have, a night with no record — a real wearable produces these and we
 * cannot. Rather than leave them reachable only by editing the mock, the menu
 * forces each one, so the states can be reviewed on a phone. The theme switch is
 * a real setting; the four below it are scaffolding and say so in the menu.
 */

export type HeaderMenuActions = {
  onSync: () => void;
  onSetStatus: (status: ConnectionState) => void;
  onToggleTemperature: () => void;
  onToggleSleep: () => void;
};

export function HealthHeader({
  name,
  status,
  lastSyncedAt,
  now,
  availability,
  source = "band",
  compact,
  syncing,
  actions,
  onOpenDevice,
}: {
  name: string;
  status: ConnectionState;
  lastSyncedAt: number | null;
  now: number;
  availability: Availability;
  /** What the chip is about: the band, or this phone's motion sensor. */
  source?: SensorSource;
  /** The dashboard has been scrolled past the threshold. */
  compact: boolean;
  syncing: boolean;
  /** The ⋮ menu. Absent, there is no menu: a phone's state is not set by hand. */
  actions?: HeaderMenuActions | undefined;
  onOpenDevice: () => void;
}) {
  const { colors } = useTheme();
  const [menuOpen, setMenuOpen] = useState(false);

  const copy = statusCopy(status, lastSyncedAt, now);
  const tone = copy.tone === "live" ? "live" : copy.tone === "notice" ? "notice" : "muted";
  const dotColour =
    copy.tone === "live" ? colors.live : copy.tone === "notice" ? colors.notice : colors.textFaint;

  // What a screen reader hears on the chip: the state, when it last spoke, and
  // that there is more behind it. The visible pill is two words; this is not.
  const chipLabel =
    source === "phone"
      ? `Motion sensor ${copy.tone === "live" ? "on" : "off"}. Last reading ${relativeTime(lastSyncedAt, now)}.`
      : `Wearable ${copy.tone === "live" ? "connected" : status === "no-device" ? "not paired" : "not connected"}. Last synced ${relativeTime(lastSyncedAt, now)}.`;

  const chip = (
    <Chip
      tone={tone}
      onPress={() => {
        haptics.impact();
        onOpenDevice();
      }}
      label={chipLabel}
      hint="Opens device status and sync details"
      leading={
        status === "syncing" || syncing ? (
          <SyncingRing colour={colors.textFaint} />
        ) : (
          <StatusDot colour={dotColour} pulse={copy.tone === "live"} />
        )
      }
    >
      {copy.label}
    </Chip>
  );

  return (
    <header
      style={{
        position: "relative",
        zIndex: 8,
        padding: `calc(${compact ? space.x1 : space.x2}px + env(safe-area-inset-top, 0px)) ${space.x2}px ${compact ? space.x1 : space.x1_5}px`,
        borderBottom: `1px solid ${colors.border}`,
        background: colors.background,
        display: "flex",
        alignItems: compact ? "center" : "flex-start",
        gap: space.x1,
        // Padding and type both ease, so the bar contracts as one object rather
        // than as a title that jumps inside a box that slides.
        transition: `padding ${motion.base}ms ${motion.standard}`,
      }}
    >
      <div
        style={{
          flex: 1,
          minWidth: 0,
          display: "flex",
          flexDirection: compact ? "row" : "column",
          alignItems: compact ? "center" : "flex-start",
          gap: compact ? space.x1 : space.x1,
        }}
      >
        <h1
          style={{
            ...(compact ? typography.heading : typography.title),
            margin: 0,
            color: colors.text,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
            transition: `font-size ${motion.base}ms ${motion.standard}`,
          }}
        >
          {greeting(now)}, {name}
        </h1>
        {chip}
      </div>

      {actions && <MenuButton open={menuOpen} onToggle={() => setMenuOpen((cur) => !cur)} />}

      <SyncPill syncing={syncing} />

      {menuOpen && actions && (
        <HeaderMenu
          status={status}
          availability={availability}
          actions={actions}
          onClose={() => setMenuOpen(false)}
        />
      )}
    </header>
  );
}

/** An open ring rather than a spinner: it says "in progress" without spinning. */
function SyncingRing({ colour }: { colour: string }) {
  return (
    <span
      aria-hidden="true"
      style={{
        width: 8,
        height: 8,
        borderRadius: radius.pill,
        border: `1.5px solid ${colour}`,
        borderTopColor: "transparent",
        flex: "0 0 auto",
        animation: "sensor-spin 900ms linear infinite",
      }}
    />
  );
}

function MenuButton({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const { colors } = useTheme();
  const [pressed, setPressed] = useState(false);
  return (
    <button
      type="button"
      onClick={onToggle}
      onPointerDown={() => setPressed(true)}
      onPointerUp={() => setPressed(false)}
      onPointerLeave={() => setPressed(false)}
      onPointerCancel={() => setPressed(false)}
      aria-label="Dashboard options"
      aria-expanded={open}
      aria-haspopup="menu"
      style={{
        width: TOUCH_MIN,
        height: TOUCH_MIN,
        marginRight: -space.x1_5,
        flex: "0 0 auto",
        display: "grid",
        placeItems: "center",
        background: pressed || open ? colors.cardPressed : "transparent",
        border: "none",
        borderRadius: radius.pill,
        color: open ? colors.text : colors.textMuted,
        cursor: "pointer",
        transition: `background-color ${motion.fast}ms ${motion.standard}`,
      }}
    >
      <MoreIcon size={20} />
    </button>
  );
}

function HeaderMenu({
  status,
  availability,
  actions,
  onClose,
}: {
  status: ConnectionState;
  availability: Availability;
  actions: HeaderMenuActions;
  onClose: () => void;
}) {
  const { colors, cardShadow } = useTheme();
  const { mode, toggle } = useThemeMode();
  const panel = useRef<HTMLDivElement>(null);

  // Escape closes, and so does the backdrop. Both, because a menu that can only
  // be dismissed by hitting the same 44px target again is a trap on a phone.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKey);
    panel.current?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  function run(action: () => void) {
    haptics.selection();
    action();
    onClose();
  }

  return (
    <>
      <button
        type="button"
        aria-label="Close options"
        onClick={onClose}
        style={{
          position: "fixed",
          inset: 0,
          background: "transparent",
          border: "none",
          cursor: "default",
          zIndex: 10,
        }}
      />
      <div
        ref={panel}
        role="menu"
        aria-label="Dashboard options"
        data-motion="enter"
        style={{
          position: "absolute",
          top: "calc(100% - 4px)",
          right: space.x2,
          zIndex: 11,
          minWidth: 232,
          padding: space.x1,
          background: colors.cardRaised,
          border: `1px solid ${colors.border}`,
          borderRadius: radius.md,
          boxShadow: cardShadow ?? "0 12px 32px rgba(2, 6, 23, 0.5)",
          display: "flex",
          flexDirection: "column",
          gap: 2,
          animation: `sensor-rise ${motion.fast}ms ${motion.standard} both`,
        }}
      >
        <MenuItem
          icon={<RefreshIcon size={16} />}
          label="Sync now"
          onSelect={() => run(actions.onSync)}
        />
        <MenuItem
          icon={mode === "dark" ? <SunIcon size={16} /> : <MoonIcon size={16} />}
          label={mode === "dark" ? "Light theme" : "Dark theme"}
          onSelect={() => run(toggle)}
        />

        <MenuNote>Mock device — for reviewing states</MenuNote>

        <MenuItem
          label={status === "connected" ? "Simulate disconnect" : "Simulate connected"}
          onSelect={() =>
            run(() => actions.onSetStatus(status === "connected" ? "disconnected" : "connected"))
          }
          checked={status === "disconnected"}
        />
        <MenuItem
          label="Simulate no device"
          onSelect={() =>
            run(() => actions.onSetStatus(status === "no-device" ? "connected" : "no-device"))
          }
          checked={status === "no-device"}
        />
        <MenuItem
          label="Temperature sensor"
          onSelect={() => run(actions.onToggleTemperature)}
          checked={availability.temperature}
        />
        <MenuItem
          label="Sleep record"
          onSelect={() => run(actions.onToggleSleep)}
          checked={availability.sleep}
        />
      </div>
    </>
  );
}

function MenuItem({
  icon,
  label,
  onSelect,
  checked,
}: {
  icon?: React.ReactNode;
  label: string;
  onSelect: () => void;
  /** Present makes this a toggle, and the state is announced, not just ticked. */
  checked?: boolean;
}) {
  const { colors } = useTheme();
  const [pressed, setPressed] = useState(false);
  const isToggle = checked !== undefined;
  return (
    <button
      type="button"
      role={isToggle ? "menuitemcheckbox" : "menuitem"}
      aria-checked={isToggle ? checked : undefined}
      onClick={onSelect}
      onPointerDown={() => setPressed(true)}
      onPointerUp={() => setPressed(false)}
      onPointerLeave={() => setPressed(false)}
      onPointerCancel={() => setPressed(false)}
      style={{
        ...typography.body,
        display: "flex",
        alignItems: "center",
        gap: space.x1_5,
        minHeight: TOUCH_MIN,
        padding: `0 ${space.x1_5}px`,
        background: pressed ? colors.cardPressed : "transparent",
        border: "none",
        borderRadius: radius.sm,
        color: colors.text,
        textAlign: "left",
        cursor: "pointer",
        transition: `background-color ${motion.fast}ms ${motion.standard}`,
      }}
    >
      <span style={{ color: colors.textMuted, display: "grid", placeItems: "center", width: 16 }}>
        {icon}
      </span>
      <span style={{ flex: 1 }}>{label}</span>
      {isToggle && (
        <>
          <span
            aria-hidden="true"
            style={{
              width: 26,
              height: 15,
              borderRadius: radius.pill,
              background: checked ? colors.accent : colors.track,
              border: `1px solid ${checked ? colors.accent : colors.borderStrong}`,
              position: "relative",
              flex: "0 0 auto",
            }}
          >
            <span
              style={{
                position: "absolute",
                top: 1.5,
                left: checked ? 12 : 1.5,
                width: 10,
                height: 10,
                borderRadius: radius.pill,
                background: checked ? colors.accentInk : colors.textFaint,
                transition: `left ${motion.fast}ms ${motion.standard}`,
              }}
            />
          </span>
          <span style={visuallyHidden}>{checked ? "on" : "off"}</span>
        </>
      )}
    </button>
  );
}

function MenuNote({ children }: { children: React.ReactNode }) {
  const { colors } = useTheme();
  return (
    <div
      style={{
        ...typography.caption,
        color: colors.textFaint,
        padding: `${space.x1}px ${space.x1_5}px ${space.half}px`,
        marginTop: space.half,
        borderTop: `1px solid ${colors.border}`,
      }}
    >
      {children}
    </div>
  );
}
