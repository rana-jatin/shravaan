import { useEffect, useRef, useState } from "react";
import { useTheme, useThemeMode } from "../theme/ThemeContext";
import { motion, radius, space, typography } from "../theme/theme";
import { Button, Chip, StatusDot, TOUCH_MIN, visuallyHidden } from "./primitives";
import { SyncPill } from "./SyncPill";
import { useToast } from "./Toast";
import { EditIcon, GearIcon, MoonIcon, RefreshIcon, SunIcon, UserIcon } from "./icons";
import { greeting, relativeTime, statusCopy } from "../services/format";
import { haptics } from "../services/haptics";
import { greet, NAME_MAX, setDisplayName } from "../profile";
import type { Availability, ConnectionState, SensorSource } from "../types/sensors";

/**
 * The header: who this is, what day it is, and whether the device is talking.
 *
 * IT COMPRESSES (brief §16). At the top of the scroll it is an avatar, a large
 * greeting and today's date, with the connection chip under them. Once the
 * dashboard has moved a little, the greeting shrinks to a single line and the
 * date and source badge step out, which gives the readings their height back.
 *
 * THE CONNECTION STATE IS A CHIP, NOT A CARD. It sits here rather than in the
 * scroll for the reason §10 gives: a permanent panel that says "Connected" every
 * day is a panel that stops being read, and the state is wanted at any scroll
 * position rather than at the bottom of one. Tapping it opens `DeviceSheet`,
 * where the battery, the last sync and the per-metric sources live.
 *
 * WHERE THE READINGS COME FROM IS ALWAYS SAID. A second chip names the source
 * — "Sample data", "This phone" or "Companion device" — so a simulated heart
 * rate is never on screen without the words that say so (see also
 * SampleDataNotice).
 *
 * THE SYNC PILL IS ANCHORED TO THIS ELEMENT. `SyncPill` positions itself against
 * the header's own box, which is why this is `position: relative` — it has to
 * hang just below the bar without being inside the scrolling content, or it
 * would scroll away from the thing it is reporting on.
 *
 * SETTINGS ARE FOR EVERYBODY. The menu used to exist only with the mock, as the
 * place its states were forced — so with a real device there was no way to
 * reach dark mode at all. It is now a labelled Settings button on every feed,
 * holding the real settings (your name, sync, theme). The mock's state
 * switches are still there, under their own heading, only for the mock.
 */

export type HeaderMenuActions = {
  onSetStatus: (status: ConnectionState) => void;
  onToggleTemperature: () => void;
  onToggleSleep: () => void;
};

const DATE = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long" });

export function HealthHeader({
  name,
  status,
  lastSyncedAt,
  now,
  availability,
  source = "band",
  scripted = false,
  compact,
  syncing,
  actions,
  onOpenDevice,
  onSync,
}: {
  /** What to call them. `null` greets without a name rather than inventing one. */
  name: string | null;
  status: ConnectionState;
  lastSyncedAt: number | null;
  now: number;
  availability: Availability;
  /** What the chip is about: the band, or this phone's motion sensor. */
  source?: SensorSource;
  /** The feed is the mock: its readings are made up, and the header says so. */
  scripted?: boolean;
  /** The dashboard has been scrolled past the threshold. */
  compact: boolean;
  syncing: boolean;
  /** The mock's state switches. Absent: a phone's or a device's state is not set by hand. */
  actions?: HeaderMenuActions | undefined;
  onOpenDevice: () => void;
  onSync: () => void;
}) {
  const { colors } = useTheme();
  const [menuOpen, setMenuOpen] = useState(false);

  const copy = statusCopy(status, lastSyncedAt, now);
  const tone = copy.tone === "live" ? "live" : copy.tone === "notice" ? "notice" : "muted";
  const dotColour =
    copy.tone === "live" ? colors.live : copy.tone === "notice" ? colors.notice : colors.textFaint;

  const sourceLabel = scripted
    ? "Sample data"
    : source === "phone"
      ? "This phone"
      : "Companion device";

  // What a screen reader hears on the chip: the state, when it last spoke, and
  // that there is more behind it. The visible pill is two words; this is not.
  const chipLabel =
    source === "phone"
      ? `Motion sensor ${copy.tone === "live" ? "on" : "off"}. Last reading ${relativeTime(lastSyncedAt, now)}.`
      : `${scripted ? "Sample device" : "Companion device"} ${copy.tone === "live" ? "connected" : status === "no-device" ? "not paired" : "not connected"}. Last synced ${relativeTime(lastSyncedAt, now)}.`;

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
        flexDirection: "column",
        gap: compact ? 0 : space.x1_5,
        // Padding and type both ease, so the bar contracts as one object rather
        // than as a title that jumps inside a box that slides.
        transition: `padding ${motion.base}ms ${motion.standard}`,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: space.x1_5 }}>
        <Avatar name={name} size={compact ? 40 : 56} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <h1
            style={{
              ...(compact ? typography.heading : typography.title),
              margin: 0,
              color: colors.text,
              // Wraps at the top of the page, where a greeting cut to "Good
              // morn…" would be the first thing anybody read; one line only
              // once the bar has contracted.
              whiteSpace: compact ? "nowrap" : "normal",
              overflow: compact ? "hidden" : "visible",
              textOverflow: compact ? "ellipsis" : undefined,

              transition: `font-size ${motion.base}ms ${motion.standard}`,
            }}
          >
            {greet(greeting(now), name)}
          </h1>
          {!compact && (
            <p
              style={{
                ...typography.label,
                fontWeight: 500,
                margin: "2px 0 0",
                color: colors.textMuted,
              }}
            >
              {DATE.format(now)}
            </p>
          )}
        </div>
        {/* Top right, in both states. The word sits UNDER the gear rather than
            beside it, so the button is 64px wide and the greeting keeps the
            width to say "Good morning" whole even with large text. */}
        <SettingsButton
          compact={compact}
          open={menuOpen}
          onToggle={() => setMenuOpen((cur) => !cur)}
        />
      </div>

      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: space.x1,
          // Compact, the chips ride on the greeting line's own height.
          marginTop: compact ? space.half : 0,
        }}
      >
        {chip}
        {!compact && <Chip tone={scripted ? "muted" : "accent"}>{sourceLabel}</Chip>}
      </div>

      <SyncPill syncing={syncing} />

      {menuOpen && (
        <HeaderMenu
          name={name}
          status={status}
          availability={availability}
          actions={actions}
          onSync={onSync}
          onClose={() => setMenuOpen(false)}
        />
      )}
    </header>
  );
}

/**
 * The person: their initial, or a plain figure when no name was given. A soft
 * mint circle, never a photo — there is no photo to show, and a stock face
 * would be somebody else.
 */
function Avatar({ name, size }: { name: string | null; size: number }) {
  const { colors } = useTheme();
  const initial = name?.trim().charAt(0).toLocaleUpperCase();
  return (
    <span
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        flex: "0 0 auto",
        borderRadius: radius.pill,
        display: "grid",
        placeItems: "center",
        background: `linear-gradient(145deg, ${colors.mint} 0%, ${colors.lavender} 100%)`,
        border: `2px solid ${colors.card}`,
        boxShadow: "0 4px 12px rgba(40, 107, 102, 0.12)",
        color: colors.mintInk,
        fontSize: size * 0.42,
        fontWeight: 700,
        transition: `width ${motion.base}ms ${motion.standard}, height ${motion.base}ms ${motion.standard}`,
      }}
    >
      {initial ? initial : <UserIcon size={size * 0.5} />}
    </span>
  );
}

/** An open ring rather than a spinner: it says "in progress" without spinning. */
function SyncingRing({ colour }: { colour: string }) {
  return (
    <span
      aria-hidden="true"
      style={{
        width: 9,
        height: 9,
        borderRadius: radius.pill,
        border: `1.5px solid ${colour}`,
        borderTopColor: "transparent",
        flex: "0 0 auto",
        animation: "sensor-spin 900ms linear infinite",
      }}
    />
  );
}

/** "Settings", in words beside the gear, so nobody has to guess what a ⋮ means. */
function SettingsButton({
  compact,
  open,
  onToggle,
}: {
  compact: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const { colors } = useTheme();
  const [pressed, setPressed] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        haptics.selection();
        onToggle();
      }}
      onPointerDown={() => setPressed(true)}
      onPointerUp={() => setPressed(false)}
      onPointerLeave={() => setPressed(false)}
      onPointerCancel={() => setPressed(false)}
      aria-label="Settings"
      aria-expanded={open}
      aria-haspopup="menu"
      style={{
        ...typography.caption,
        fontWeight: 650,
        minWidth: compact ? TOUCH_MIN : 68,
        minHeight: compact ? TOUCH_MIN : 64,
        flex: "0 0 auto",
        display: "inline-flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 2,
        // Grows with the word when text is large, rather than spilling it.
        padding: compact ? 0 : `${space.half}px ${space.x1}px`,
        background: pressed || open ? colors.cardPressed : colors.card,
        border: `1px solid ${colors.border}`,
        borderRadius: compact ? radius.pill : radius.lg,
        color: colors.text,
        cursor: "pointer",
        transition: `background-color ${motion.fast}ms ${motion.standard}`,
      }}
    >
      <span style={{ color: colors.accent, display: "grid" }}>
        <GearIcon size={22} />
      </span>
      {!compact && "Settings"}
    </button>
  );
}

function HeaderMenu({
  name,
  status,
  availability,
  actions,
  onSync,
  onClose,
}: {
  name: string | null;
  status: ConnectionState;
  availability: Availability;
  actions?: HeaderMenuActions | undefined;
  onSync: () => void;
  onClose: () => void;
}) {
  const { colors, raisedShadow } = useTheme();
  const { mode, toggle } = useThemeMode();
  const toast = useToast();
  const panel = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);

  // Escape closes, and so does the backdrop. Both, because a menu that can only
  // be dismissed by hitting the same target again is a trap on a phone.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKey);
    panel.current?.querySelector<HTMLElement>("button, input")?.focus();
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, editing]);

  function run(action: () => void, said?: string) {
    haptics.selection();
    action();
    if (said) toast(said);
    onClose();
  }

  return (
    <>
      <button
        type="button"
        aria-label="Close settings"
        onClick={onClose}
        style={{
          position: "fixed",
          inset: 0,
          background: colors.scrim,
          border: "none",
          cursor: "default",
          zIndex: 10,
          animation: `sensor-fade-in ${motion.base}ms linear both`,
        }}
      />
      <div
        ref={panel}
        role={editing ? "dialog" : "menu"}
        aria-label={editing ? "Your name" : "Settings"}
        data-motion="enter"
        style={{
          position: "absolute",
          top: "calc(100% + 4px)",
          left: space.x2,
          right: space.x2,
          zIndex: 11,
          maxWidth: 400,
          marginLeft: "auto",
          padding: space.x1_5,
          background: colors.cardRaised,
          border: `1px solid ${colors.border}`,
          borderRadius: radius.lg,
          boxShadow: raisedShadow ?? "0 12px 32px rgba(0, 0, 0, 0.4)",
          display: "flex",
          flexDirection: "column",
          gap: 2,
          maxHeight: "70dvh",
          overflowY: "auto",
          animation: `sensor-rise ${motion.base}ms ${motion.standard} both`,
        }}
      >
        {editing ? (
          <NameEditor
            name={name}
            onDone={(saved) => {
              if (saved !== undefined) {
                setDisplayName(saved);
                haptics.success();
                toast(
                  saved.trim()
                    ? `I’ll call you ${saved.trim().slice(0, NAME_MAX)}`
                    : "Name cleared",
                );
              }
              onClose();
            }}
          />
        ) : (
          <>
            <MenuItem
              icon={<EditIcon size={22} />}
              label="Your name"
              detail={name ?? "Not set"}
              onSelect={() => setEditing(true)}
            />
            <MenuItem
              icon={<RefreshIcon size={22} />}
              label="Sync now"
              onSelect={() => run(onSync)}
            />
            <MenuItem
              icon={mode === "dark" ? <SunIcon size={22} /> : <MoonIcon size={22} />}
              label={mode === "dark" ? "Light theme" : "Dark theme"}
              detail={mode === "dark" ? "For the daytime" : "Easier in the evening"}
              onSelect={() => run(toggle, mode === "dark" ? "Light theme on" : "Dark theme on")}
            />

            {actions && (
              <>
                <MenuNote>Sample device — for reviewing how the page looks</MenuNote>
                <MenuItem
                  label={status === "connected" ? "Simulate disconnect" : "Simulate connected"}
                  onSelect={() =>
                    run(() =>
                      actions.onSetStatus(status === "connected" ? "disconnected" : "connected"),
                    )
                  }
                  checked={status === "disconnected"}
                />
                <MenuItem
                  label="Simulate no device"
                  onSelect={() =>
                    run(() =>
                      actions.onSetStatus(status === "no-device" ? "connected" : "no-device"),
                    )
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
              </>
            )}
          </>
        )}
      </div>
    </>
  );
}

/**
 * "What should I call you?" One field, kept on this phone (profile.ts). An
 * empty name clears it. `onDone(undefined)` is a cancel.
 */
function NameEditor({
  name,
  onDone,
}: {
  name: string | null;
  onDone: (saved: string | undefined) => void;
}) {
  const { colors } = useTheme();
  const [value, setValue] = useState(name ?? "");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onDone(value);
      }}
      style={{ display: "flex", flexDirection: "column", gap: space.x1_5, padding: space.half }}
    >
      <label htmlFor="sh-name" style={{ ...typography.heading, color: colors.text }}>
        What should I call you?
      </label>
      <input
        id="sh-name"
        value={value}
        maxLength={NAME_MAX}
        autoComplete="given-name"
        onChange={(e) => setValue(e.target.value)}
        placeholder="Your name"
        style={{
          ...typography.body,
          minHeight: TOUCH_MIN,
          padding: `0 ${space.x2}px`,
          borderRadius: radius.md,
          border: `2px solid ${colors.borderStrong}`,
          background: colors.card,
          color: colors.text,
        }}
      />
      <p style={{ ...typography.caption, color: colors.textMuted, margin: 0 }}>
        Kept on this phone only, for the greetings. Leave it empty to clear it.
      </p>
      <div style={{ display: "flex", gap: space.x1 }}>
        <button
          type="submit"
          style={{
            ...typography.label,
            flex: 1,
            minHeight: TOUCH_MIN,
            borderRadius: radius.pill,
            border: "none",
            background: colors.accent,
            color: colors.accentInk,
            cursor: "pointer",
          }}
        >
          Save
        </button>
        <Button onPress={() => onDone(undefined)}>Cancel</Button>
      </div>
    </form>
  );
}

function MenuItem({
  icon,
  label,
  detail,
  onSelect,
  checked,
}: {
  icon?: React.ReactNode;
  label: string;
  /** A second line: the current value, in words. */
  detail?: string;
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
        minHeight: TOUCH_MIN + 4,
        padding: `${space.half}px ${space.x1_5}px`,
        background: pressed ? colors.cardPressed : "transparent",
        border: "none",
        borderRadius: radius.md,
        color: colors.text,
        textAlign: "left",
        cursor: "pointer",
        transition: `background-color ${motion.fast}ms ${motion.standard}`,
      }}
    >
      {icon !== undefined && (
        <span style={{ color: colors.accent, display: "grid", placeItems: "center", width: 24 }}>
          {icon}
        </span>
      )}
      <span style={{ flex: 1, minWidth: 0 }}>
        {label}
        {detail !== undefined && (
          <span style={{ ...typography.caption, display: "block", color: colors.textMuted }}>
            {detail}
          </span>
        )}
      </span>
      {isToggle && (
        <>
          <span
            aria-hidden="true"
            style={{
              width: 44,
              height: 26,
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
                top: 2,
                left: checked ? 20 : 2,
                width: 20,
                height: 20,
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
        color: colors.textMuted,
        padding: `${space.x1_5}px ${space.x1_5}px ${space.half}px`,
        marginTop: space.half,
        borderTop: `1px solid ${colors.border}`,
      }}
    >
      {children}
    </div>
  );
}
