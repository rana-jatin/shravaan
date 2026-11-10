/**
 * The settings screen, and the one place a person can see what the device was told.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS WHEN THE VOICE PATH ALREADY SETS ALL OF IT. Two reasons, and
 * the second is the real one.
 *
 * A device with no screen can take "call me Amma" and it cannot show you that
 * it did. Somebody who is not sure whether the thing heard them has no way to
 * check, and "say it again and hope" is not a control.
 *
 * And the memory switch needs somewhere it can be found by a person who did not
 * already know it existed. A privacy control you have to guess the phrasing of
 * is not one.
 *
 * WHAT IS DELIBERATELY NOT HERE: a list of remembered facts to review and
 * delete. Facts live in an in-process store on the companion with no HTTP
 * surface at all, and they do not survive a restart — a screen listing them
 * would be listing something untrue by tomorrow. The voice path has
 * `forget_this` and `recall`, and this panel has the global off switch. See
 * docs/08-follow-ups.md; revisit once ADR 0004 lands.
 *
 * A WIRING PROOF, like the rest of this package. Real form, real API, real
 * validation errors — and a login box rather than a session, because this app
 * has no router and no auth to hang one on.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { useState } from "react";
import { SPEAKABLE_LANGUAGES } from "@sp-i/web-client/languages.ts";
import {
  ApiError,
  login,
  readPreferences,
  writePreferences,
  type Preferences as Prefs,
  type PreferencesPatch,
} from "./safetyApi";

const PACE_MIN = 0.6;
const PACE_MAX = 1.4;

export function Preferences() {
  const [token, setToken] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [prefs, setPrefs] = useState<Prefs | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  // Form state, held apart from `prefs` so an unsaved edit is visibly unsaved
  // and a failed write does not leave the screen claiming a value the service
  // rejected.
  const [name, setName] = useState("");
  const [pronouns, setPronouns] = useState("");
  const [language, setLanguage] = useState("");
  const [pace, setPace] = useState(1.0);
  const [brief, setBrief] = useState(false);
  const [memory, setMemory] = useState(true);

  function load(from: Prefs) {
    setPrefs(from);
    setName(from.preferred_name ?? "");
    setPronouns(from.pronouns ?? "");
    setLanguage(from.preferred_language ?? "");
    setPace(from.speech_pace ?? 1.0);
    setBrief(from.response_length === "brief");
    setMemory(from.memory_enabled);
  }

  async function run(work: () => Promise<Prefs>) {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      load(await work());
      setSaved(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function signIn(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const t = await login(email, password);
      setToken(t);
      load(await readPreferences(t));
      setPassword("");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function save() {
    if (!token) return;
    // An empty name is sent as null, which CLEARS it — the service treats
    // absent and null differently on purpose, and this is the button that
    // needs the difference: "go back to the name on my account".
    const patch: PreferencesPatch = {
      preferred_name: name.trim() === "" ? null : name.trim(),
      pronouns: pronouns.trim() === "" ? null : pronouns.trim(),
      preferred_language: language === "" ? null : language,
      speech_pace: pace,
      response_length: brief ? "brief" : "normal",
      memory_enabled: memory,
    };
    void run(() => writePreferences(token, patch));
  }

  if (!token) {
    return (
      <section style={section}>
        <h2 style={heading}>Companion settings</h2>
        <p style={muted}>
          What the device calls you, how it speaks, and whether it remembers anything between
          conversations. Sign in to the safety service to read or change them.
        </p>
        <form
          onSubmit={(e) => void signIn(e)}
          style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}
        >
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="email"
            autoComplete="username"
            style={{ padding: "0.5rem" }}
            required
          />
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="password"
            autoComplete="current-password"
            style={{ padding: "0.5rem" }}
            required
          />
          <button type="submit" disabled={busy}>
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </form>
        {error && <p style={{ color: "crimson" }}>{error}</p>}
      </section>
    );
  }

  return (
    <section style={section}>
      <h2 style={heading}>Companion settings</h2>
      <p style={muted}>
        These are the settings <em>you chose</em>. The device also remembers things you mention in
        conversation; that is separate, and the switch at the bottom turns it off.
      </p>

      <div style={{ display: "grid", gap: "0.75rem", maxWidth: 420 }}>
        <label>
          <div>What should it call you?</div>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="leave blank to use your account name"
            style={{ padding: "0.5rem", width: "100%", boxSizing: "border-box" }}
            maxLength={80}
          />
        </label>

        <label>
          <div>Pronouns</div>
          <input
            value={pronouns}
            onChange={(e) => setPronouns(e.target.value)}
            placeholder="leave blank for they/them"
            style={{ padding: "0.5rem", width: "100%", boxSizing: "border-box" }}
            maxLength={32}
          />
        </label>

        <label>
          <div>Language to start in</div>
          <select
            value={language}
            onChange={(e) => setLanguage(e.target.value)}
            style={{ padding: "0.5rem" }}
          >
            <option value="">(no preference)</option>
            {SPEAKABLE_LANGUAGES.map((l) => (
              <option key={l.code} value={l.code}>
                {l.name}
              </option>
            ))}
          </select>
          <div style={muted}>
            It still follows you if you switch language mid-conversation. This only decides where it
            starts.
          </div>
        </label>

        <label>
          <div>Speaking speed — {pace.toFixed(2)}×</div>
          <input
            type="range"
            min={PACE_MIN}
            max={PACE_MAX}
            step={0.05}
            value={pace}
            onChange={(e) => setPace(Number(e.target.value))}
            style={{ width: "100%" }}
          />
        </label>

        <label>
          <input type="checkbox" checked={brief} onChange={(e) => setBrief(e.target.checked)} />{" "}
          Keep replies short
        </label>

        <label>
          <input type="checkbox" checked={memory} onChange={(e) => setMemory(e.target.checked)} />{" "}
          Remember things between conversations
        </label>
        {!memory && (
          <p style={muted}>
            With this off, the device will not bring up anything from previous conversations and
            will not write anything new down.
          </p>
        )}

        <div style={{ display: "flex", gap: "0.75rem", alignItems: "center" }}>
          <button onClick={save} disabled={busy}>
            {busy ? "Saving…" : "Save"}
          </button>
          {saved && !error && <span style={{ color: "green" }}>Saved</span>}
        </div>

        <p style={muted}>
          Last changed: {prefs?.updated_at ? new Date(prefs.updated_at).toLocaleString() : "never"}
        </p>
      </div>

      {error && <p style={{ color: "crimson" }}>{error}</p>}
    </section>
  );
}

const section: React.CSSProperties = {
  margin: "2rem 0",
  paddingTop: "1.5rem",
  borderTop: "1px solid #ddd",
};
const heading: React.CSSProperties = { fontSize: "1.1rem", marginBottom: "0.25rem" };
const muted: React.CSSProperties = { color: "#666", fontSize: "0.9rem" };
