import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { themes, type Theme, type ThemeMode } from "./theme";

/**
 * Dark first, light supported, and the choice survives a reload.
 *
 * Dark is the default rather than `prefers-color-scheme` on purpose: this screen
 * is most often opened at the edges of the day, and the chat tab it sits beside
 * has always been dark. A stored choice wins over both.
 */

const STORAGE_KEY = "shravaan.theme";

type ThemeContextValue = { theme: Theme; mode: ThemeMode; toggle: () => void };

const ThemeContext = createContext<ThemeContextValue | null>(null);

function storedMode(): ThemeMode {
  try {
    return localStorage.getItem(STORAGE_KEY) === "light" ? "light" : "dark";
  } catch {
    // Private browsing throws on access rather than returning null.
    return "dark";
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
  // under the address bar, so it has to follow the theme too.
  useEffect(() => {
    document.body.style.background = themes[mode].colors.background;
    document.documentElement.style.colorScheme = mode;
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
