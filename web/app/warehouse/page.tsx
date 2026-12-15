"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { api, ApiError, fmtTime } from "@/lib/client";
import { ErrorBox, Status } from "@/components/ui";

type WTable = {
  name: string; rows: number | null; loaded: { job?: string; snapshot?: string; loadedAt?: string };
  version: number | null; versions: number; columns: { name: string; type: string }[];
};
type Warehouse = { schema: string; tables: WTable[]; cluster: { engine: string; status: string; minAcu: number; maxAcu: number; pauseAfterSeconds: number } };
type Preview = { columns: string[]; rows: unknown[][]; limit: number };

class StillWaking extends Error {
  constructor() {
    super("The warehouse is still waking up. Try again in a minute.");
  }
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((ok, no) => {
    const t = setTimeout(ok, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), no(new DOMException("aborted", "AbortError"))), { once: true });
  });

/** Aurora Serverless v2 pauses at 0 ACU; the API answers 503 while it resumes. Retry every 5 s for about a minute. */
async function wake<T>(path: string, signal: AbortSignal, onWaking: (since: number | null) => void): Promise<T> {
  const start = Date.now();
  try {
    for (;;) {
      try {
        return await api<T>("GET", path);
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 503)) throw e;
        if (Date.now() - start >= 60_000) throw new StillWaking();
        onWaking(start);
        await sleep(5000, signal);
      }
    }
  } finally {
    if (!signal.aborted) onWaking(null);
  }
}

function WakingNote({ since }: { since: number }) {
  const [now, setNow] = useState(since);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const secs = Math.round((now - since) / 1000);
  return (
    <p className="announce">
      Waking the warehouse. Aurora is resuming from its pause; this usually takes about 15 s.
      {secs > 15 && <span className="muted-on-yellow">{secs} s so far</span>}
    </p>
  );
}

function Problem({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  if (!(error instanceof StillWaking)) return <ErrorBox error={error} />;
  return (
    <div role="alert">
      <p>{error.message}</p>
      <button className="btn btn-line btn-small" onClick={onRetry}>Try again</button>
    </div>
  );
}

export default function WarehousePage() {
  const [w, setW] = useState<Warehouse | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [since, setSince] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const ac = new AbortController();
    wake<Warehouse>("/warehouse", ac.signal, setSince).then(
      (r) => !ac.signal.aborted && setW(r),
      (e) => !ac.signal.aborted && setError(e),
    );
    return () => ac.abort();
  }, [attempt]);

  return (
    <>
      <h1>Warehouse</h1>
      <p className="muted">
        The lake (Athena and Iceberg) keeps every version of every table. The warehouse (Aurora PostgreSQL) holds the
        latest version of each, as a normal Postgres table for apps that want one. A Glue job loads it after each run, in
        one transaction.
      </p>
      <p className="small">
        <Link href="/monitoring/">Load history and alarms</Link>
      </p>
      <div aria-live="polite">{since != null && <WakingNote since={since} />}</div>
      {!w ? (
        error ? (
          <Problem error={error} onRetry={() => (setError(null), setAttempt((n) => n + 1))} />
        ) : (
          since == null && <p className="muted">Loading the warehouse…</p>
        )
      ) : (
        <>
          <p className="muted row" style={{ justifyContent: "flex-start" }}>
            {w.cluster.engine} · <Status value={w.cluster.status.toUpperCase()} />
          </p>
          <div className="cards" style={{ marginTop: 12 }}>
            <div><span className="big">{w.cluster.minAcu}–{w.cluster.maxAcu}</span>ACU, min to max</div>
            <div><span className="big">{w.cluster.pauseAfterSeconds} s</span>idle before it pauses</div>
          </div>
          <p className="muted small">
            Schema <span className="mono">{w.schema}</span>
          </p>

          {w.tables.length === 0 && <p className="muted">No tables loaded yet. Each finished upload loads its table here.</p>}
          {w.tables.map((t) => (
            <TableSection key={t.name} t={t} />
          ))}
        </>
      )}
    </>
  );
}

function TableSection({ t }: { t: WTable }) {
  const [p, setP] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [since, setSince] = useState<number | null>(null);
  const [error, setError] = useState<unknown>(null);
  const ac = useRef<AbortController | null>(null);
  useEffect(() => () => ac.current?.abort(), []);

  async function preview() {
    ac.current?.abort();
    const c = (ac.current = new AbortController());
    setBusy(true);
    setError(null);
    try {
      const r = await wake<Preview>(`/warehouse/${encodeURIComponent(t.name)}`, c.signal, setSince);
      if (!c.signal.aborted) setP(r);
    } catch (e) {
      if (!c.signal.aborted) setError(e);
    } finally {
      if (!c.signal.aborted) setBusy(false);
    }
  }

  return (
    <section aria-labelledby={`w-${t.name}`}>
      <h2 id={`w-${t.name}`}>
        <Link href={`/table/?name=${encodeURIComponent(t.name)}`} className="mono">{t.name}</Link>
      </h2>
      <p className="muted">
        {t.rows == null ? "–" : t.rows.toLocaleString()} rows ·{" "}
        {t.version != null ? `version ${t.version} of ${t.versions}` : "older version"} · loaded {fmtTime(t.loaded.loadedAt)}
        {t.loaded.job && (
          <>
            {" · "}
            <Link href={`/job/?id=${t.loaded.job}`}>from this upload</Link>
          </>
        )}
      </p>
      <details>
        <summary className="small">
          {t.columns.length} {t.columns.length === 1 ? "column" : "columns"}
        </summary>
        <ul className="small">
          {t.columns.map((c) => (
            <li key={c.name}>
              <span className="mono">{c.name}</span> <span className="muted">{c.type}</span>
            </li>
          ))}
        </ul>
      </details>
      {p ? (
        <div className="scroll">
          <table className="data">
            <thead>
              <tr>{p.columns.map((c) => <th scope="col" key={c}>{c}</th>)}</tr>
            </thead>
            <tbody>
              {p.rows.map((row, i) => (
                <tr key={i}>
                  {row.map((v, j) => (
                    <td key={j} className="clip">{v == null ? <span className="muted">null</span> : String(v)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {p.rows.length === 0 && <p className="muted">The table is empty.</p>}
          {p.rows.length >= p.limit && <p className="muted small">Showing the first {p.limit} rows.</p>}
        </div>
      ) : (
        !(error instanceof StillWaking) && (
          <button className="btn btn-line btn-small" disabled={busy} onClick={preview}>
            {busy ? "Reading…" : "Preview rows"}
          </button>
        )
      )}
      <div aria-live="polite">{since != null && <WakingNote since={since} />}</div>
      {error != null && <Problem error={error} onRetry={preview} />}
    </section>
  );
}
