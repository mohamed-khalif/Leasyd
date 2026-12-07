import { useEffect, useMemo, useRef, useState } from "react";
import { fmtNum, fmtTime } from "../lib/format";
import { Range } from "../time";

export type Series = { label: string; color: string; points: [number, number][] }; // [epoch ms, value]

/** Line/area chart over time: y ticks, x time labels, legend, hover readout. */
export function TimeSeries(props: { series: Series[]; range: Range; height?: number; unit?: string; area?: boolean;
                                   threshold?: number | null; thresholds?: { value: number; color: string }[]; legend?: boolean;
                                   format?: (v: number) => string; dots?: boolean }) {
  const fmt = props.format ?? ((v: number) => `${fmtNum(v)}${props.unit ?? ""}`);
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(600);
  const [hover, setHover] = useState<number | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const h = props.height ?? 160, padR = 8, padT = 8, padB = 22;
  // Loops, not Math.min(...points): spreading a big result (~100k+ points) throws a RangeError.
  // "Now" when the data or range came, not per render: hovering re-renders, and the axis mustn't creep.
  const now = useMemo(() => Date.now(), [props.series, props.range]);   // eslint-disable-line react-hooks/exhaustive-deps -- read again when the data or range changes
  const x1 = props.range.to ?? now;
  let x0 = props.range.from ?? x1 - props.range.minutes * 60_000;
  const lines = [...(props.threshold != null ? [{ value: props.threshold, color: "var(--sev-error)" }] : []), ...(props.thresholds ?? [])];
  let top = Math.max(0, ...lines.map((l) => l.value));
  for (const s of props.series) for (const [t, v] of s.points) { if (t < x0) x0 = t; if (v > top) top = v; }
  const ymax = niceMax(top > 0 ? top : 1);   // small values (ratios, rates) get their own scale
  // Room for the longest axis label ("6,000 ms"): about 6 px per character of the 10 px mono font.
  const padL = Math.max(44, 10 + 6.2 * Math.max(...[0, ymax / 2, ymax].map((v) => fmt(v).length)));
  const X = (t: number) => padL + ((t - x0) / (x1 - x0 || 1)) * (w - padL - padR);
  const Y = (v: number) => padT + (1 - v / ymax) * (h - padT - padB);
  const ticksY = [0, ymax / 2, ymax];
  const nX = Math.max(2, Math.min(5, Math.floor((w - padL - padR) / 64)));   // time labels need ~64 px each
  const ticksX = Array.from({ length: nX }, (_, i) => x0 + ((x1 - x0) * (i + 0.5)) / nX);

  const hoverT = hover == null ? null : x0 + ((hover - padL) / (w - padL - padR)) * (x1 - x0);
  const nearest = (s: Series) => {
    if (hoverT == null || !s.points.length) return null;
    return s.points.reduce((a, b) => (Math.abs(b[0] - hoverT) < Math.abs(a[0] - hoverT) ? b : a));
  };

  // The lines: sorted and drawn once per data and size, not on every hover.
  const paths = useMemo(() => props.series.map((s) => {
    const pts = [...s.points].sort((a, b) => a[0] - b[0]);
    if (!pts.length) return null;
    const line = pts.map((p, i) => `${i ? "L" : "M"}${px(X(p[0]))},${px(Y(p[1]))}`).join(" ");
    return (
      <g key={s.label}>
        {props.area !== false && (
          <path d={`${line} L${px(X(pts[pts.length - 1][0]))},${Y(0)} L${px(X(pts[0][0]))},${Y(0)} Z`}
                fill={s.color} opacity={0.14} />
        )}
        <path d={line} fill="none" stroke={s.color} strokeWidth={1.4} />
        {props.dots && pts.length <= 120 && pts.map((p) => <circle key={p[0]} cx={X(p[0])} cy={Y(p[1])} r={1.6} fill={s.color} />)}
      </g>
    );
  }), [props.series, props.area, props.dots, x0, x1, w, h, padL, ymax]);   // eslint-disable-line react-hooks/exhaustive-deps -- X and Y are made from these

  return (
    <div>
      {props.legend !== false && <div className="legend">{props.series.map((s) => <span key={s.label}><i style={{ background: s.color }} />{s.label}</span>)}</div>}
      <div ref={box} style={{ position: "relative" }}>
        <svg width={w} height={h} style={{ display: "block" }}
             onMouseMove={(e) => setHover(e.nativeEvent.offsetX)} onMouseLeave={() => setHover(null)}>
          {ticksY.map((v) => (
            <g key={v}>
              <line x1={padL} x2={w - padR} y1={Y(v)} y2={Y(v)} stroke="var(--chart-grid)" strokeDasharray={v ? "2 3" : undefined} />
              <text x={padL - 6} y={Y(v) + 3} textAnchor="end" fill="var(--chart-axis)" style={{ font: "10px var(--font-mono)" }}>
                {fmt(v)}
              </text>
            </g>
          ))}
          {ticksX.map((t) => (
            <text key={t} x={X(t)} y={h - 6} textAnchor="middle" fill="var(--chart-axis)" style={{ font: "10px var(--font-mono)" }}>
              {fmtTime(new Date(t).toISOString(), props.range)}
            </text>
          ))}
          {paths}
          {lines.map((l) => (
            <line key={`${l.value}${l.color}`} x1={padL} x2={w - padR} y1={Y(l.value)} y2={Y(l.value)} stroke={l.color} strokeDasharray="5 4" />
          ))}
          {hover != null && hover > padL && hover < w - padR && (
            <line x1={hover} x2={hover} y1={padT} y2={h - padB} stroke="var(--text-3)" strokeDasharray="3 3" />
          )}
        </svg>
        {hoverT != null && hover! > padL && hover! < w - padR && (
          <div style={{
            position: "absolute", top: 4, left: Math.min(hover! + 12, w - 190), pointerEvents: "none",
            background: "var(--bg-elevated)", border: "1px solid var(--border-strong)", borderRadius: "var(--radius-md)",
            padding: "6px 9px", font: "11px var(--font-mono)", minWidth: 150, zIndex: 2, boxShadow: "var(--shadow-tip)",
          }}>
            <div className="faint" style={{ marginBottom: 3 }}>{fmtTime(new Date(hoverT).toISOString(), { ...props.range, minutes: 60 })}</div>
            {props.series.slice(0, 8).map((s) => {
              const p = nearest(s);
              return p && <div key={s.label}><i style={{ display: "inline-block", width: 8, height: 8, background: s.color, marginRight: 6, borderRadius: "var(--radius-xs)" }} />
                {s.label} <b style={{ float: "right", marginLeft: 12 }}>{fmt(p[1])}</b></div>;
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function niceMax(v: number): number {
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 1.5, 2, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

/** An SVG coordinate to a tenth of a pixel (path text, not display). */
const px = (v: number) => (Math.round(v * 10) / 10).toString();
