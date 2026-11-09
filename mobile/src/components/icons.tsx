/**
 * The icon set, drawn inline.
 *
 * Emoji were the chat tab's shortcut (💬, 🎙) and they do not survive this
 * screen: an emoji renders in the platform's own colours, at the platform's own
 * weight, so four vital cards would carry four unrelated illustrations in four
 * palettes — which is precisely the rainbow the brief rules out. These take
 * `currentColor` and a single stroke width, so an icon is always the same weight
 * as the label beside it and always the theme's colour.
 *
 * Each is decorative: the card next to it already names the metric in text, so
 * they are `aria-hidden` and never the only carrier of anything.
 */

type IconProps = { size?: number; strokeWidth?: number };

function Svg({
  size = 16,
  strokeWidth = 1.7,
  children,
}: IconProps & { children: React.ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      style={{ display: "block", flex: "0 0 auto" }}
    >
      {children}
    </svg>
  );
}

export function HeartIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 20s-7-4.35-7-9.5A4.5 4.5 0 0 1 12 7a4.5 4.5 0 0 1 7 3.5c0 5.15-7 9.5-7 9.5Z" />
    </Svg>
  );
}

/** Heart with a trace through it — the tab icon, and heart-rate detail. */
export function HeartPulseIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 20s-7-4.35-7-9.5A4.5 4.5 0 0 1 12 7a4.5 4.5 0 0 1 7 3.5c0 5.15-7 9.5-7 9.5Z" />
      <path d="M8 13h2l1.2-2.2L13 15l1.2-2h2" />
    </Svg>
  );
}

/** A droplet for blood oxygen — the pulse-oximeter convention. */
export function DropletIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 3.5s5 5.2 5 8.9a5 5 0 0 1-10 0c0-3.7 5-8.9 5-8.9Z" />
    </Svg>
  );
}

/** The trace on a monitor, for pulse rate. */
export function WaveIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 12h3.5l1.7-4.5L11 17l2.2-7 1.6 4h4.2" />
    </Svg>
  );
}

export function ThermometerIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M14 14.8V5a2 2 0 1 0-4 0v9.8a4 4 0 1 0 4 0Z" />
      <path d="M12 16.5v-2" />
    </Svg>
  );
}

export function StepsIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M6.5 14c-1.4 0-2-1-2-2.6 0-2.3.8-4.9 2.6-4.9 1.5 0 2 1.4 2 3.1 0 2-1 4.4-2.6 4.4Z" />
      <path d="M5 16.4c0 1.4.6 2.3 2 2.3 1.5 0 2.3-.8 2.3-2 0-.7-.3-1.2-.6-1.7" />
      <path d="M17 11c1.4 0 2-1 2-2.6 0-2.3-.8-4.9-2.6-4.9-1.5 0-2 1.4-2 3.1 0 2 1 4.4 2.6 4.4Z" />
      <path d="M15.5 13.4c0 1.4.6 2.3 2 2.3 1.5 0 2.3-.8 2.3-2 0-.7-.3-1.2-.6-1.7" />
    </Svg>
  );
}

export function MoonIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M20 14.5A8 8 0 0 1 9.5 4a7.5 7.5 0 1 0 10.5 10.5Z" />
    </Svg>
  );
}

export function ChatIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M20 12.5a7.5 7.5 0 0 1-7.5 7.5H9l-4 2.5V19a7.5 7.5 0 1 1 15-6.5Z" />
    </Svg>
  );
}

export function MicIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3" />
    </Svg>
  );
}

export function WatchIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="6.5" y="6.5" width="11" height="11" rx="3.5" />
      <path d="M9.5 6.5 9 3h6l-.5 3.5M9.5 17.5 9 21h6l-.5-3.5" />
    </Svg>
  );
}

export function MoreIcon(props: IconProps) {
  return (
    <Svg {...props} strokeWidth={2.2}>
      <path d="M12 6.2v.1M12 12v.1M12 17.8v.1" />
    </Svg>
  );
}

export function ChevronLeftIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M14.5 5 8 12l6.5 7" />
    </Svg>
  );
}

export function ChevronRightIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M9.5 5 16 12l-6.5 7" />
    </Svg>
  );
}

export function SunIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M18.7 5.3l-1.4 1.4M6.7 17.3l-1.4 1.4" />
    </Svg>
  );
}

/** A tick, for a sync that landed. Paired with a word, never used alone. */
export function CheckIcon(props: IconProps) {
  return (
    <Svg {...props} strokeWidth={2.4}>
      <path d="M4.5 12.5 9.5 17.5 19.5 7" />
    </Svg>
  );
}

/** The band, in the device sheet header and the connection chip. */
export function BatteryIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="2.5" y="8" width="16" height="8" rx="2.5" />
      <path d="M21 11v2" />
    </Svg>
  );
}

export function RefreshIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M20 12a8 8 0 1 1-2.6-5.9" />
      <path d="M20 4.5V10h-5.5" />
    </Svg>
  );
}
