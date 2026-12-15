"use client";
import { useEffect, useState } from "react";
import { api, fmtTime, fmtUsd } from "@/lib/client";
import { ErrorBox } from "@/components/ui";

type Cost = {
  mine: { window: string; days: { date: string; usd: number; runs: number }[]; byService: Record<string, number>; totalUsd: number; runs: number };
};

/** Horizontal bars, longest first, scaled to the largest value. */
function Bars({ values, label }: { values: Record<string, number>; label: string }) {
  const rows = Object.entries(values).sort((a, b) => b[1] - a[1]);
  const max = Math.max(...rows.map(([, v]) => v), 0);
  return (
    <ul className="bars" aria-label={label}>
      {rows.map(([k, v]) => (
        <li key={k}>
          <span>{k}</span>
          <span className="bar" aria-hidden="true">
            <span style={{ width: max ? `${(100 * v) / max}%` : 0 }} />
          </span>
          <span className="mono">{fmtUsd(v)}</span>
        </li>
      ))}
    </ul>
  );
}

const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);

export default function CostPage() {
  const [c, setC] = useState<Cost | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    api<Cost>("GET", "/cost").then(setC, setError);
  }, []);

  if (!c) return error ? <ErrorBox error={error} /> : <p className="muted">Loading costs…</p>;
  const me = c.mine;
  const days = me.days.filter((d) => d.runs > 0 || d.usd > 0);

  return (
    <>
      <h1>Your fares, last 30 days</h1>
      <p className="muted">
        What your runs would cost at AWS list prices, before the free tier. The Aurora line is an upper bound: it counts
        5 minutes awake for every load.
      </p>
      <div className="cards" style={{ marginTop: 20 }}>
        <div><span className="big">{fmtUsd(me.totalUsd)}</span>total</div>
        <div><span className="big">{me.runs}</span>runs</div>
        <div><span className="big">{me.runs ? fmtUsd(me.totalUsd / me.runs) : "–"}</span>per run</div>
      </div>

      <h2>By service</h2>
      {Object.values(me.byService).some((v) => v > 0) ? (
        <Bars values={me.byService} label="Your fares by service" />
      ) : (
        <p className="muted">No runs in the last 30 days.</p>
      )}

      <h2>By day</h2>
      {days.length === 0 ? (
        <p className="muted">No runs in the last 30 days.</p>
      ) : (
        <div className="scroll">
          <table className="data">
            <thead>
              <tr><th scope="col">Date</th><th scope="col" className="num">Runs</th><th scope="col" className="num">Fares</th></tr>
            </thead>
            <tbody>
              {days.map((d) => (
                <tr key={d.date}>
                  <td>{d.date}</td><td className="num">{d.runs}</td><td className="num mono">{fmtUsd(d.usd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small">Days without runs are left out.</p>
        </div>
      )}

    </>
  );
}
