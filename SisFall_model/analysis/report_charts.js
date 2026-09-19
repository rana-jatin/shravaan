/* ---------- tiny svg helpers ---------- */
const SVGNS = "http://www.w3.org/2000/svg";
const el = (n, a = {}, p) => {
  const e = document.createElementNS(SVGNS, n);
  for (const k in a) e.setAttribute(k, a[k]);
  if (p) p.appendChild(e);
  return e;
};
const svg = (host, w, h) => {
  const s = el(
    "svg",
    { viewBox: `0 0 ${w} ${h}`, width: w, height: h, role: "img" },
    document.getElementById(host),
  );
  return s;
};
const V = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const fmt = (v, d = 2) => v.toFixed(d).replace(/\.?0+$/, (m) => (m.includes(".") ? "" : m));

const tip = document.getElementById("tip");
function hover(node, html) {
  const show = (e) => {
    tip.innerHTML = html;
    tip.style.opacity = 1;
    const r = tip.getBoundingClientRect();
    let x = e.clientX + 14,
      y = e.clientY - r.height - 10;
    if (x + r.width > innerWidth - 8) x = e.clientX - r.width - 14;
    if (y < 8) y = e.clientY + 18;
    tip.style.left = x + "px";
    tip.style.top = y + "px";
  };
  node.addEventListener("pointerenter", show);
  node.addEventListener("pointermove", show);
  node.addEventListener("pointerleave", () => (tip.style.opacity = 0));
  node.style.cursor = "crosshair";
}
function label(s, x, y, t, o = {}) {
  const e = el("text", Object.assign({ x, y, "font-size": 10.5 }, o), s);
  e.textContent = t;
  return e;
}

/* ---------- 0. stat strip ---------- */
(function () {
  const S = D.summary;
  const items = [
    ["4,505", "recordings parsed", "of 4,510 claimed"],
    ["15.86<small>M</small>", "samples", "9 channels @ 200 Hz"],
    ["22.0<small>h</small>", "total duration", "14.5 h ADL / 7.5 h falls"],
    ["38", "subjects", "23 adults / 15 elderly"],
    ["0", "malformed rows", "integrity is clean"],
    ["0.9999", "AUC from one scalar", "the posture shortcut"],
  ];
  document.getElementById("stats").innerHTML = items
    .map(
      ([v, k, s]) =>
        `<div class="stat"><span class="v">${v}</span><span class="k">${k}</span></div>`,
    )
    .join("");
})();

/* ---------- 1. f95 vs energy ---------- */
(function () {
  const d = D.f95_energy,
    W = 640,
    H = 300,
    M = { t: 12, r: 108, b: 42, l: 46 };
  const s = svg("c-f95", W, H);
  const xs = (v) =>
    M.l +
    ((Math.log10(v) - Math.log10(0.02)) / (Math.log10(1.2) - Math.log10(0.02))) * (W - M.l - M.r);
  const ys = (v) => H - M.b - ((v - 5) / 45) * (H - M.t - M.b);
  const g = el("g", { class: "grid" }, s);
  [10, 20, 30, 40, 50].forEach((v) => {
    el("line", { x1: M.l, x2: W - M.r, y1: ys(v), y2: ys(v) }, g);
    s.appendChild(label(s, M.l - 8, ys(v) + 3.5, v, { "text-anchor": "end" }));
  });
  [0.025, 0.05, 0.1, 0.25, 0.5, 1].forEach((v) => {
    el("line", { x1: xs(v), x2: xs(v), y1: M.t, y2: H - M.b }, g);
    s.appendChild(label(s, xs(v), H - M.b + 15, v, { "text-anchor": "middle" }));
  });
  el("line", { x1: M.l, x2: W - M.r, y1: H - M.b, y2: H - M.b, stroke: V("--rule-2") }, s);
  s.appendChild(
    label(s, (M.l + W - M.r) / 2, H - 8, "median signal energy  (s.d. of |a|, g)", {
      "text-anchor": "middle",
      "font-size": 11,
    }),
  );
  s.appendChild(label(s, 8, ys(28), "f95", { "font-size": 11 }));
  s.appendChild(label(s, 8, ys(28) + 13, "Hz", { "font-size": 11 }));
  d.forEach((p) => {
    const c = p.is_fall ? V("--s2") : V("--s1");
    const n = el(
      "circle",
      {
        cx: xs(p.energy),
        cy: ys(p.f95),
        r: 5,
        fill: c,
        stroke: V("--surface"),
        "stroke-width": 2,
        opacity: 0.92,
      },
      s,
    );
    hover(
      n,
      `<b>${p.code}</b> ${p.activity}<br><span class="r">f95</span> <b>${p.f95} Hz</b> · <span class="r">energy</span> <b>${p.energy} g</b>`,
    );
  });
  [
    ["D16", 9, 4],
    ["D05", 9, 4],
    ["D04", 9, 4],
    ["F01", -9, 4],
    ["F05", 9, 4],
  ].forEach(([c, dx, dy]) => {
    const p = d.find((x) => x.code === c);
    if (!p) return;
    s.appendChild(
      label(s, xs(p.energy) + dx, ys(p.f95) + dy, c, {
        fill: V("--ink-2"),
        "font-size": 10,
        "text-anchor": dx < 0 ? "end" : "start",
      }),
    );
  });
  const lg = el("g", {}, s);
  [
    ["ADL", V("--s1")],
    ["Fall", V("--s2")],
  ].forEach(([t, c], i) => {
    el("circle", { cx: W - M.r + 16, cy: M.t + 12 + i * 19, r: 5, fill: c }, lg);
    lg.appendChild(
      label(s, W - M.r + 27, M.t + 16 + i * 19, t, { fill: V("--ink-2"), "font-size": 11.5 }),
    );
  });
})();

/* ---------- 2. device fingerprint ---------- */
(function () {
  const d = D.devices,
    W = 640,
    H = 340,
    M = { t: 14, r: 132, b: 44, l: 52 };
  const s = svg("c-dev", W, H);
  const xs = (v) => M.l + ((v + 4) / 8.5) * (W - M.l - M.r);
  const ys = (v) => H - M.b - ((v + 0.5) / 5.5) * (H - M.t - M.b);
  const g = el("g", { class: "grid" }, s);
  [-3, -2, -1, 0, 1, 2, 3, 4].forEach((v) => {
    el("line", { x1: xs(v), x2: xs(v), y1: M.t, y2: H - M.b }, g);
    s.appendChild(label(s, xs(v), H - M.b + 15, v, { "text-anchor": "middle" }));
  });
  [0, 1, 2, 3, 4, 5].forEach((v) => {
    el("line", { x1: M.l, x2: W - M.r, y1: ys(v), y2: ys(v) }, g);
    s.appendChild(label(s, M.l - 8, ys(v) + 3.5, v, { "text-anchor": "end" }));
  });
  s.appendChild(
    label(s, (M.l + W - M.r) / 2, H - 8, "gyro x-axis zero-rate offset  (°/s)", {
      "text-anchor": "middle",
      "font-size": 11,
    }),
  );
  s.appendChild(label(s, 8, ys(3.2), "gyro y", { "font-size": 11 }));
  s.appendChild(label(s, 8, ys(3.2) + 13, "°/s", { "font-size": 11 }));
  const NAME = { 1: "B", 3: "C", 4: "A", 2: "—" };
  const COL = { 4: V("--s1"), 1: V("--s2"), 3: V("--s3"), 2: V("--ink-3") };
  d.forEach((p) => {
    const n = el(
      "circle",
      {
        cx: xs(p.gx),
        cy: ys(p.gy),
        r: 5.5,
        fill: COL[p.dev],
        stroke: V("--surface"),
        "stroke-width": 2,
        opacity: 0.93,
      },
      s,
    );
    hover(
      n,
      `<b>${p.subject}</b> · unit ${NAME[p.dev]}<br><span class="r">bias</span> x <b>${p.gx}</b> · y <b>${p.gy}</b> · z <b>${p.gz}</b> °/s`,
    );
  });
  const lg = el("g", {}, s);
  [
    ["Unit A", "SA01–13, SE01–05", 4, 10],
    ["Unit B", "SA02–12, SE02–06", 1, 8],
    ["Unit C", "SA14–23, SE07–15", 3, 19],
    ["SA06", "alone", 2, 1],
  ].forEach(([t, sub, k, n], i) => {
    const y = M.t + 12 + i * 34;
    el("rect", { x: W - M.r + 10, y: y - 9, width: 11, height: 11, rx: 2.5, fill: COL[k] }, lg);
    lg.appendChild(
      label(s, W - M.r + 27, y, `${t}  n=${n}`, {
        fill: V("--ink"),
        "font-size": 11.5,
        "font-weight": 600,
      }),
    );
    lg.appendChild(label(s, W - M.r + 10, y + 13, sub, { fill: V("--ink-3"), "font-size": 9.5 }));
  });
})();

/* ---------- 3. posture histogram ---------- */
(function () {
  const P = D.posture_hist,
    W = 700,
    H = 300,
    M = { t: 16, r: 20, b: 46, l: 52 };
  const s = svg("c-post", W, H);
  const nb = P.adl.length,
    bw = (W - M.l - M.r) / nb;
  const mx = Math.max(...P.adl, ...P.fall);
  const ys = (v) => H - M.b - (v / mx) * (H - M.t - M.b);
  const g = el("g", { class: "grid" }, s);
  [0, 250, 500, 750, 1000, 1250].forEach((v) => {
    if (v > mx) return;
    el("line", { x1: M.l, x2: W - M.r, y1: ys(v), y2: ys(v) }, g);
    s.appendChild(label(s, M.l - 8, ys(v) + 3.5, v.toLocaleString(), { "text-anchor": "end" }));
  });
  for (let i = 0; i < nb; i++) {
    const x0 = M.l + i * bw;
    [
      ["adl", V("--s1"), 0],
      ["fall", V("--s2"), 1],
    ].forEach(([k, c, j]) => {
      const v = P[k][i];
      if (!v) return;
      const w = bw / 2 - 1;
      const n = el(
        "rect",
        {
          x: x0 + j * (bw / 2) + 0.5,
          y: ys(v),
          width: Math.max(w, 1),
          height: H - M.b - ys(v),
          fill: c,
          rx: Math.min(2.5, w / 2),
        },
        s,
      );
      hover(
        n,
        `<b>${P.edges[i]}–${P.edges[i + 1]}°</b><br>${k === "adl" ? "ADL" : "Fall"} trials: <b>${v.toLocaleString()}</b>`,
      );
    });
  }
  el("line", { x1: M.l, x2: W - M.r, y1: H - M.b, y2: H - M.b, stroke: V("--rule-2") }, s);
  [0, 30, 60, 90, 120, 150, 180].forEach((v) => {
    const x = M.l + (v / 5) * bw;
    s.appendChild(label(s, x, H - M.b + 16, v + "°", { "text-anchor": "middle" }));
  });
  const tx = M.l + (56 / 5) * bw;
  el(
    "line",
    {
      x1: tx,
      x2: tx,
      y1: M.t,
      y2: H - M.b,
      stroke: V("--ink-3"),
      "stroke-width": 1.5,
      "stroke-dasharray": "5 4",
    },
    s,
  );
  s.appendChild(
    label(s, tx + 7, M.t + 12, "56° threshold", { fill: V("--ink-2"), "font-size": 10.5 }),
  );
  s.appendChild(
    label(s, tx + 7, M.t + 25, "0 false positives · 9 missed falls", {
      fill: V("--ink-3"),
      "font-size": 9.5,
    }),
  );
  s.appendChild(
    label(
      s,
      (M.l + W - M.r) / 2,
      H - 8,
      "tilt over final 2 s, relative to the trial's own start  (degrees)",
      { "text-anchor": "middle", "font-size": 11 },
    ),
  );
  s.appendChild(label(s, 14, M.t + 4, "trials", { "font-size": 11 }));
})();

/* ---------- 4. traces ---------- */
(function () {
  const T = D.traces,
    cols = T.length;
  const PW = 176,
    PH = 108,
    GX = 16,
    GY = 34,
    M = { t: 20, l: 46, b: 34 };
  const W = M.l + cols * (PW + GX),
    H = M.t + 2 * PH + GY + M.b + 14;
  const s = svg("c-trace", W, H);
  const smvMax = Math.ceil(Math.max(...T.flatMap((t) => t.smv)) / 2) * 2;
  const rows = [
    { key: "smv", max: smvMax, ticks: [0, smvMax / 2, smvMax], unit: "|a|  (g)", y0: M.t },
    { key: "tilt", max: 180, ticks: [0, 90, 180], unit: "tilt  (°)", y0: M.t + PH + GY },
  ];
  rows.forEach((r) => {
    s.appendChild(
      label(s, 6, r.y0 + PH / 2 - 6, r.unit.split("  ")[0], {
        "font-size": 11,
        fill: V("--ink-2"),
      }),
    );
    s.appendChild(label(s, 6, r.y0 + PH / 2 + 7, r.unit.split("  ")[1], { "font-size": 10 }));
  });
  T.forEach((tr, ci) => {
    const x0 = M.l + ci * (PW + GX);
    const tmax = tr.t[tr.t.length - 1];
    const xs = (v) => x0 + (v / tmax) * PW;
    const isF = tr.code[0] === "F";
    const col = isF ? V("--s2") : V("--s1");
    s.appendChild(
      label(s, x0, M.t - 8, tr.code, { "font-size": 11.5, fill: col, "font-weight": 600 }),
    );
    s.appendChild(
      label(s, x0 + 30, M.t - 8, tr.activity.replace(/ \(.*\)/, ""), {
        "font-size": 9.5,
        fill: V("--ink-3"),
      }),
    );
    rows.forEach((r) => {
      const ys = (v) => r.y0 + PH - (Math.min(v, r.max) / r.max) * PH;
      const g = el("g", { class: "grid" }, s);
      r.ticks.forEach((v) => {
        el("line", { x1: x0, x2: x0 + PW, y1: ys(v), y2: ys(v) }, g);
        if (ci === 0)
          s.appendChild(
            label(s, x0 - 6, ys(v) + 3.5, v, { "text-anchor": "end", "font-size": 9.5 }),
          );
      });
      el("rect", { x: x0, y: r.y0, width: PW, height: PH, fill: "none", stroke: V("--rule") }, s);
      const d = [];
      const step = Math.max(1, Math.floor(tr.t.length / (PW * 1.6)));
      for (let i = 0; i < tr.t.length; i += step) {
        let v = tr[r.key][i];
        for (let k = i; k < Math.min(i + step, tr.t.length); k++)
          if (
            Math.abs(tr[r.key][k] - (r.key === "smv" ? 1 : 0)) >
            Math.abs(v - (r.key === "smv" ? 1 : 0))
          )
            v = tr[r.key][k];
        d.push(`${d.length ? "L" : "M"}${xs(tr.t[i]).toFixed(1)},${ys(v).toFixed(1)}`);
      }
      el(
        "path",
        {
          d: d.join(""),
          fill: "none",
          stroke: col,
          "stroke-width": 1.4,
          "stroke-linejoin": "round",
          opacity: 0.95,
        },
        s,
      );
      if (r.key === "tilt") {
        el(
          "line",
          {
            x1: x0,
            x2: x0 + PW,
            y1: ys(60),
            y2: ys(60),
            stroke: V("--ink-3"),
            "stroke-dasharray": "4 3",
            "stroke-width": 1,
          },
          s,
        );
      }
      const pk = Math.max(...tr[r.key]);
      if (r.key === "smv")
        s.appendChild(
          label(s, x0 + PW - 3, r.y0 + 12, fmt(pk, 1) + " g", {
            "text-anchor": "end",
            "font-size": 10,
            fill: V("--ink-2"),
            "font-weight": 600,
          }),
        );
      if (r.key === "tilt")
        s.appendChild(
          label(
            s,
            x0 + PW - 3,
            r.y0 + 12,
            "ends " + Math.round(tr.tilt[tr.tilt.length - 1]) + "°",
            { "text-anchor": "end", "font-size": 10, fill: V("--ink-2"), "font-weight": 600 },
          ),
        );
      const hit = el("rect", { x: x0, y: r.y0, width: PW, height: PH, fill: "transparent" }, s);
      hover(
        hit,
        `<b>${tr.code}</b> ${tr.activity}<br><span class="r">peak |a|</span> <b>${fmt(Math.max(...tr.smv), 1)} g</b><br><span class="r">final tilt</span> <b>${Math.round(tr.tilt[tr.tilt.length - 1])}°</b>`,
      );
    });
    s.appendChild(
      label(s, x0 + PW / 2, H - 16, "0 – " + Math.round(tmax) + " s", {
        "text-anchor": "middle",
        "font-size": 9.5,
      }),
    );
  });
})();

/* ---------- 5. per-activity peak range ---------- */
(function () {
  const d = D.activity_box,
    RH = 16.5,
    W = 792,
    M = { t: 26, r: 196, b: 34, l: 46 };
  const H = M.t + d.length * RH + M.b;
  const s = svg("c-box", W, H);
  const xmax = 24;
  const xs = (v) => M.l + (Math.min(v, xmax) / xmax) * (W - M.l - M.r);
  const g = el("g", { class: "grid" }, s);
  [0, 4, 8, 12, 16, 20, 24].forEach((v) => {
    el("line", { x1: xs(v), x2: xs(v), y1: M.t - 4, y2: H - M.b + 2 }, g);
    s.appendChild(label(s, xs(v), H - M.b + 15, v, { "text-anchor": "middle" }));
  });
  const tx = xs(3.036);
  el(
    "line",
    {
      x1: tx,
      x2: tx,
      y1: M.t - 4,
      y2: H - M.b + 2,
      stroke: V("--ink-3"),
      "stroke-width": 1.5,
      "stroke-dasharray": "5 4",
    },
    s,
  );
  s.appendChild(
    label(s, tx + 6, M.t - 9, "3.04 g threshold", { fill: V("--ink-2"), "font-size": 10 }),
  );
  d.forEach((p, i) => {
    const y = M.t + i * RH + RH / 2,
      c = p.is_fall ? V("--s2") : V("--s1");
    el(
      "line",
      { x1: xs(p.p5), x2: xs(p.p95), y1: y, y2: y, stroke: c, "stroke-width": 1.5, opacity: 0.5 },
      s,
    );
    el(
      "rect",
      {
        x: xs(p.p25),
        y: y - 4,
        width: Math.max(xs(p.p75) - xs(p.p25), 2),
        height: 8,
        fill: c,
        rx: 2.5,
        opacity: 0.34,
      },
      s,
    );
    el(
      "circle",
      { cx: xs(p.p50), cy: y, r: 4, fill: c, stroke: V("--surface"), "stroke-width": 1.6 },
      s,
    );
    s.appendChild(
      label(s, M.l - 8, y + 3.5, p.code, {
        "text-anchor": "end",
        "font-size": 10,
        fill: c,
        "font-weight": 600,
      }),
    );
    const nm = p.activity.replace(/->/g, "→").replace(/ \((slip|trip|faint)\)/, "");
    s.appendChild(
      label(s, W - M.r + 12, y + 3.5, nm.length > 30 ? nm.slice(0, 29) + "…" : nm, {
        "font-size": 9.5,
        fill: V("--ink-3"),
      }),
    );
    const hit = el(
      "rect",
      { x: M.l, y: y - RH / 2, width: W - M.l - M.r, height: RH, fill: "transparent" },
      s,
    );
    hover(
      hit,
      `<b>${p.code}</b> ${p.activity}<br><span class="r">median peak</span> <b>${p.p50} g</b> · <span class="r">p5–p95</span> <b>${p.p5}–${p.p95} g</b><br><span class="r">max</span> <b>${p.mx} g</b> · <span class="r">n</span> ${p.n} trials`,
    );
  });
  s.appendChild(
    label(s, (M.l + W - M.r) / 2, H - 6, "peak acceleration magnitude  (g)", {
      "text-anchor": "middle",
      "font-size": 11,
    }),
  );
})();

/* ---------- 6. operating curve ---------- */
(function () {
  /* keep the plotted domain: the thr=0.9999 point collapses to 39% sensitivity
     and is reported in prose instead of squashing the axis */
  const d = D.op_curve.filter((p) => p.fa_h >= 0.4 && p.se >= 0.92).sort((a, b) => a.fa_h - b.fa_h);
  const W = 726,
    H = 326,
    M = { t: 18, r: 158, b: 46, l: 56 };
  const s = svg("c-roc", W, H);
  const lo = 0.4,
    hi = 16;
  const xs = (v) =>
    M.l + ((Math.log10(v) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo))) * (W - M.l - M.r);
  const ys = (v) => H - M.b - ((v - 0.92) / 0.08) * (H - M.t - M.b);
  const g = el("g", { class: "grid" }, s);
  [0.93, 0.95, 0.97, 0.99].forEach((v) => {
    el("line", { x1: M.l, x2: W - M.r, y1: ys(v), y2: ys(v) }, g);
    s.appendChild(
      label(s, M.l - 8, ys(v) + 3.5, (v * 100).toFixed(0) + "%", { "text-anchor": "end" }),
    );
  });
  [0.5, 1, 2, 4, 8, 16].forEach((v) => {
    el("line", { x1: xs(v), x2: xs(v), y1: M.t, y2: H - M.b }, g);
    s.appendChild(label(s, xs(v), H - M.b + 16, v, { "text-anchor": "middle" }));
  });
  el("line", { x1: M.l, x2: W - M.r, y1: H - M.b, y2: H - M.b, stroke: V("--rule-2") }, s);
  el(
    "path",
    {
      d: d
        .map((p, i) => `${i ? "L" : "M"}${xs(p.fa_h).toFixed(1)},${ys(p.se).toFixed(1)}`)
        .join(""),
      fill: "none",
      stroke: V("--s1"),
      "stroke-width": 2.5,
      "stroke-linejoin": "round",
    },
    s,
  );
  d.forEach((p) => {
    const n = el(
      "circle",
      {
        cx: xs(p.fa_h),
        cy: ys(p.se),
        r: 4.5,
        fill: V("--s1"),
        stroke: V("--surface"),
        "stroke-width": 2,
      },
      s,
    );
    hover(
      n,
      `<span class="r">threshold</span> <b>${p.thr}</b><br><span class="r">trial sensitivity</span> <b>${(p.se * 100).toFixed(2)}%</b><br><span class="r">false alarms</span> <b>${p.fa_h}/h</b> (${p.fa} events)`,
    );
  });
  const mark = d.find((p) => p.thr === 0.9);
  if (mark) {
    el(
      "circle",
      {
        cx: xs(mark.fa_h),
        cy: ys(mark.se),
        r: 8,
        fill: "none",
        stroke: V("--s1"),
        "stroke-width": 1.5,
        opacity: 0.5,
      },
      s,
    );
    s.appendChild(
      label(s, xs(mark.fa_h) - 10, ys(mark.se) - 14, "thr 0.9 · 98.6% @ 1.52/h", {
        "text-anchor": "end",
        "font-size": 10.5,
        fill: V("--ink"),
        "font-weight": 600,
      }),
    );
  }
  const CO = D.op_cohort;
  [
    ["SA", V("--s3"), "adults"],
    ["SE", V("--s2"), "elderly"],
  ].forEach(([k, c, nm], j) => {
    const p = CO[k].find((x) => x.thr === 0.9);
    const n = el(
      "rect",
      {
        x: xs(p.fa_h) - 4,
        y: ys(mark.se) - 4,
        width: 8,
        height: 8,
        rx: 1.5,
        fill: c,
        stroke: V("--surface"),
        "stroke-width": 1.5,
        transform: `rotate(45 ${xs(p.fa_h)} ${ys(mark.se)})`,
      },
      s,
    );
    hover(
      n,
      `<b>${nm}</b> at threshold 0.9<br><span class="r">false alarms</span> <b>${p.fa_h}/h</b>`,
    );
  });
  const lg = el("g", {}, s);
  [
    ["all subjects", V("--s1"), "line"],
    ["adults", V("--s3"), "d"],
    ["elderly", V("--s2"), "d"],
  ].forEach(([t, c, kind], i) => {
    const y = M.t + 14 + i * 21;
    if (kind === "line")
      el(
        "line",
        {
          x1: W - M.r + 12,
          x2: W - M.r + 27,
          y1: y - 4,
          y2: y - 4,
          stroke: c,
          "stroke-width": 2.5,
        },
        lg,
      );
    else
      el(
        "rect",
        {
          x: W - M.r + 16,
          y: y - 8,
          width: 8,
          height: 8,
          rx: 1.5,
          fill: c,
          transform: `rotate(45 ${W - M.r + 20} ${y - 4})`,
        },
        lg,
      );
    lg.appendChild(label(s, W - M.r + 34, y, t, { fill: V("--ink-2"), "font-size": 11.5 }));
  });
  ["diamonds mark the same", "threshold (0.9), split", "by cohort"].forEach((t, i) =>
    s.appendChild(
      label(s, W - M.r + 12, M.t + 92 + i * 12, t, { fill: V("--ink-3"), "font-size": 9.5 }),
    ),
  );
  s.appendChild(
    label(s, (M.l + W - M.r) / 2, H - 8, "false-alarm events per hour of ADL  (log scale)", {
      "text-anchor": "middle",
      "font-size": 11,
    }),
  );
  s.appendChild(
    label(s, 0, 0, "fall trials detected", {
      "font-size": 11,
      "text-anchor": "middle",
      transform: `translate(14 ${(M.t + H - M.b) / 2}) rotate(-90)`,
    }),
  );
})();

/* ---------- rail scroll-spy ---------- */
(function () {
  const links = [...document.querySelectorAll(".rail a")];
  const secs = links.map((a) => document.querySelector(a.getAttribute("href")));
  const io = new IntersectionObserver(
    (es) => {
      es.forEach((e) => {
        if (!e.isIntersecting) return;
        links.forEach((l) => l.classList.remove("on"));
        const i = secs.indexOf(e.target);
        if (i >= 0) links[i].classList.add("on");
      });
    },
    { rootMargin: "-10% 0px -75% 0px" },
  );
  secs.forEach((s) => s && io.observe(s));
})();
