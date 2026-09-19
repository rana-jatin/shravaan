/**
 * The safety service, from the browser.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * A SECOND ARROW OUT OF THIS PACKAGE, AND THE FIRST ONE THAT IS NOT A SOCKET.
 * Until now `frontend/` spoke exactly one protocol: the device WebSocket, to
 * `backend`. Preferences do not live there. They are rows in Postgres on
 * `elderguard-backend`, because that is the only service in this system with a
 * database that outlives a deployment and a row that already means "this
 * person" — see the note on its `user_preferences` model.
 *
 * So the dashboard talks to that service directly rather than proxying through
 * `backend`. A proxy would mean `backend` holding a user credential it has no
 * other use for, on a server whose entire authentication story today is "the
 * device WebSocket has none".
 *
 * ⚠ THE TOKEN IS HELD IN REACT STATE AND NOWHERE ELSE. Not localStorage: this
 * is a bearer token for somebody's account on a service that holds their health
 * record, and a page refresh asking for the password again is a smaller cost
 * than a token sitting in a store every script on the origin can read.
 * ─────────────────────────────────────────────────────────────────────────────
 */

/** Settings a person chose. Mirrors `AgentPreferences` on both other sides. */
export type Preferences = {
  preferred_name: string | null;
  pronouns: string | null;
  preferred_language: string | null;
  timezone: string | null;
  speech_pace: number | null;
  response_length: "brief" | "normal" | null;
  memory_enabled: boolean;
  updated_at: string | null;
};

/**
 * A partial update. NULL CLEARS, ABSENT LEAVES ALONE — the distinction the
 * whole API is built on, and the reason "use my account name again" is a button
 * here rather than an instruction to retype your own name.
 */
export type PreferencesPatch = Partial<{
  [K in keyof Omit<Preferences, "updated_at">]: Preferences[K] | null;
}>;

const BASE: string =
  (import.meta.env["VITE_SAFETY_API_BASE"] as string | undefined) ?? "http://localhost:8000/api/v1";

/**
 * A failure with the service's own words in it.
 *
 * FastAPI puts the reason in `detail` — "a name is at most 80 characters",
 * "not a BCP-47 language tag" — and those are the sentences that make a
 * rejected form fixable. Swallowing them for a generic "something went wrong"
 * is how a validation rule becomes a mystery.
 */
export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "ApiError";
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: {
        accept: "application/json",
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...init.headers,
      },
    });
  } catch {
    // A CORS refusal and a service that is down are indistinguishable from
    // here, so the message names both rather than guessing.
    throw new ApiError(
      0,
      `Could not reach ${BASE} — is it running, and does it allow this origin?`,
    );
  }

  const text = await res.text();
  if (!res.ok) throw new ApiError(res.status, detailOf(text) ?? `HTTP ${res.status}`);
  return (text === "" ? undefined : JSON.parse(text)) as T;
}

/** FastAPI's `detail`, which is a string for an HTTPException and a list for a 422. */
function detailOf(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { detail?: unknown };
    const detail = parsed.detail;
    if (typeof detail === "string") return detail;
    if (Array.isArray(detail)) {
      const first = detail[0] as { msg?: string; loc?: unknown[] } | undefined;
      if (first?.msg) {
        const field = Array.isArray(first.loc) ? first.loc[first.loc.length - 1] : null;
        // Pydantic prefixes its own messages with "Value error, ".
        const msg = first.msg.replace(/^Value error,\s*/, "");
        return field ? `${String(field)}: ${msg}` : msg;
      }
    }
  } catch {
    /* not JSON — fall through to the status line */
  }
  return null;
}

export async function login(email: string, password: string): Promise<string> {
  const body = await request<{ access_token: string }>("/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
  return body.access_token;
}

export function readPreferences(token: string): Promise<Preferences> {
  return request<Preferences>("/preferences/me", {
    headers: { authorization: `Bearer ${token}` },
  });
}

export function writePreferences(token: string, patch: PreferencesPatch): Promise<Preferences> {
  return request<Preferences>("/preferences/me", {
    method: "PUT",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(patch),
  });
}
