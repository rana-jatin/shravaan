import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { themes, type Theme, type ThemeMode } from "./theme";

/**
 * Light first, dark supported, and the choice survives a reload.
 *
 * Light is the default for every tab now — chat and voice included — because the
 * calm palette is the product's face (see `theme.ts`). Dark is offered from the
 * health tab's ⋮ menu for whoever wants it in the evening. A stored choice wins.
 *
 * THE KEY IS NEW ON PURPOSE. Under the old key dark was the default, and a
 * stored "dark" there was mostly a developer flipping the toggle to look at the
 * light theme and back. Carrying it over would open those browsers on the dark
 * screen this change exists to retire — and with the device or phone feed there
 * is no ⋮ menu to switch it back from.
 */

const STORAGE_KEY = "shravaan.theme.v2";

type ThemeContextValue = { theme: Theme; mode: ThemeMode; toggle: () => void };

const ThemeContext = createContext<ThemeContextValue | null>(null);

function storedMode(): ThemeMode {
  try {
    return localStorage.getItem(STORAGE_KEY) === "dark" ? "dark" : "light";
  } catch {
    // Private browsing throws on access rather than returning null.
    return "light";
  }
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [mode, setMode] = useState<ThemeMode>(storedMode);

  const toggle = useCallback(() => {
    setMode((cur) => {
      const next = cur === "dark" ? "light" : "dark";
      try {
        localStorage.setItem(STORAGE_KEY, next);
      } catch {
        // Not being able to remember the choice is not a reason to refuse it.
      }
      return next;
    });
  }, []);

  // The body background shows through behind the scroll overscroll area and
  // under the address bar, so it has to follow the theme too. The custom
  // properties are for the few things inline styles cannot reach — an input's
  // placeholder and the keyboard focus ring (index.css).
  useEffect(() => {
    const { colors } = themes[mode];
    const root = document.documentElement;
    document.body.style.background = colors.background;
    document.body.style.color = colors.text;
    root.style.colorScheme = mode;
    root.style.setProperty("--sh-faint", colors.textFaint);
    root.style.setProperty("--sh-accent", colors.accent);
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", colors.background);
  }, [mode]);

  const value = useMemo(() => ({ theme: themes[mode], mode, toggle }), [mode, toggle]);

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): Theme {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error("useTheme() outside ThemeProvider");
  return ctx.theme;
}

export function useThemeMode(): { mode: ThemeMode; toggle: () => void } {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error("useThemeMode() outside ThemeProvider");
  return { mode: ctx.mode, toggle: ctx.toggle };
}
