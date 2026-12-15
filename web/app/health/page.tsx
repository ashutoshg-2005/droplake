"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, fmtTime, fmtUsd } from "@/lib/client";
import { ErrorBox } from "@/components/ui";

type Mine = {
  runs: number; ready: number; failed: number; running: number; successRate: number | null;
  p50Seconds: number | null; p95Seconds: number | null; rowsIn: number; rowsQuarantined: number;
  avgQuality: number | null; spendUsd: number; failures: { job: string; filename?: string; at?: string }[];
};

const secs = (s: number | null) => (s == null ? "–" : `${s.toFixed(1)} s`);

export default function HealthPage() {
  const [h, setH] = useState<{ mine: Mine } | null>(null);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(() => api<{ mine: Mine }>("GET", "/health").then(setH, setError), []);
  useEffect(() => {
    load();
  }, [load]);

  if (!h) return error ? <ErrorBox error={error} /> : <p className="muted">Loading health…</p>;
  const me = h.mine;

  return (
    <>
      <h1>Your runs, last 7 days</h1>
      <p className="muted">From your own jobs only. Durations run from the pipeline picking up the file to the table being ready.</p>
      <div className="cards quad" style={{ marginTop: 20 }}>
        <div><span className="big">{me.runs}</span>uploads</div>
        <div><span className={`big ${me.failed ? "bad" : ""}`}>{me.failed}</span>failed</div>
        <div><span className="big">{me.successRate == null ? "–" : `${me.successRate.toFixed(0)}%`}</span>succeeded</div>
        <div><span className="big">{secs(me.p50Seconds)}</span>median run</div>
        <div><span className="big">{secs(me.p95Seconds)}</span>p95 run</div>
        <div><span className="big">{me.rowsIn.toLocaleString()}</span>rows in, {me.rowsQuarantined.toLocaleString()} quarantined</div>
        <div><span className="big">{me.avgQuality == null ? "–" : `${me.avgQuality}%`}</span>average quality</div>
        <div><span className="big">{fmtUsd(me.spendUsd)}</span>at list price</div>
      </div>
      {me.running > 0 && <p className="muted">{me.running} still running.</p>}
      <p className="small">
        <Link href="/rejected/">Rejected rows</Link> · <Link href="/monitoring/">Warehouse loads</Link>
      </p>

      <h2>Your failed runs</h2>
      {me.failures.length === 0 ? (
        <p className="muted">None this week.</p>
      ) : (
        <ul>
          {me.failures.map((f) => (
            <li key={f.job}>
              <Link href={`/job/?id=${f.job}`}>{f.filename ?? f.job}</Link> <span className="muted">{fmtTime(f.at)}</span>
            </li>
          ))}
        </ul>
      )}

      <ErrorBox error={error} />
    </>
  );
}
