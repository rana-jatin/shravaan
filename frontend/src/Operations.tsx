import { useState } from "react";
import { describeEvent, short } from "@sp-i/web-client/ops.ts";
import { useOpsEvents } from "./useOpsEvents";

const DEFAULT_URL = "ws://localhost:8080/events";

const STATUS_LABEL: Record<string, string> = {
  idle: "Not connected",
  connecting: "Connecting…",
  live: "Live",
  closed: "Closed",
};

/**
 * What the voice server is doing right now, for whoever runs it: live
 * sessions, what each has lost, and the last few things that happened.
 *
 * Every session on the server, not just this page's own device socket, which
 * is why it asks for the operator token rather than reusing a device's. It
 * never shows what anybody said: the stream does not carry it.
 */
export function Operations() {
  const [url, setUrl] = useState(DEFAULT_URL);
  // Held here and nowhere else. See useOpsEvents.ts.
  const [token, setToken] = useState("");
  const { status, ops, error, connect, disconnect } = useOpsEvents();
  const connected = status === "live" || status === "connecting";

  return (
    <section style={{ margin: "2rem 0", borderTop: "1px solid #ddd", paddingTop: "1rem" }}>
      <h2>Operations</h2>
      <p style={{ color: "#666" }}>
        Every live session on the server, as it happens. Needs the server's OPERATOR_TOKEN, which
        this page keeps in memory only.
      </p>

      <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
        <input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          style={{ flex: 2, minWidth: 0, padding: "0.5rem" }}
          disabled={connected}
          aria-label="Events URL"
        />
        <input
          type="password"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder="Operator token"
          style={{ flex: 1, minWidth: 0, padding: "0.5rem" }}
          disabled={connected}
          autoComplete="off"
        />
        {connected ? (
          <button onClick={disconnect}>Disconnect</button>
        ) : (
          <button onClick={() => connect(url, token)} disabled={token === ""}>
            Connect
          </button>
        )}
      </div>
      <p>
        {STATUS_LABEL[status] ?? status}
        {error && <span style={{ color: "crimson" }}> — {error}</span>}
      </p>

      {status !== "idle" && (
        <>
          <h3>Live sessions ({ops.sessions.length})</h3>
          {ops.sessions.length === 0 ? (
            <p style={{ color: "#666" }}>None.</p>
          ) : (
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead>
                <tr style={{ textAlign: "left" }}>
                  <th>Session</th>
                  <th>Person</th>
                  <th>Language</th>
                  <th>Degraded</th>
                </tr>
              </thead>
              <tbody>
                {ops.sessions.map((s) => (
                  <tr key={s.sid}>
                    <td title={s.sid}>
                      <code>{short(s.sid)}</code>
                    </td>
                    <td>{s.uid}</td>
                    <td>{s.language}</td>
                    <td style={{ color: s.degraded.length > 0 ? "#b9770e" : "#666" }}>
                      {s.degraded.length > 0 ? s.degraded.join(", ") : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <h3>Recent</h3>
          {ops.recent.length === 0 ? (
            <p style={{ color: "#666" }}>Nothing yet since connecting.</p>
          ) : (
            <ul style={{ paddingLeft: "1.2rem", fontSize: "0.9rem" }}>
              {ops.recent.map((line, i) => (
                <li key={`${line.at}-${i}`}>
                  <span style={{ color: "#666" }}>{new Date(line.at).toLocaleTimeString()}</span>{" "}
                  {describeEvent(line.event)}
                </li>
              ))}
            </ul>
          )}

          <h3>Capabilities</h3>
          <ul style={{ paddingLeft: "1.2rem", fontSize: "0.9rem" }}>
            {ops.capabilities.map((c) => (
              <li key={c.name}>
                <strong>{c.name}</strong>: {c.tools.length} tools
                {c.routes.length > 0 && <> · {c.routes.join(", ")}</>}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
