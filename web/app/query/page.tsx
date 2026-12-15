"use client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { api, fmtBytes, fmtTime } from "@/lib/client";
import { ErrorBox } from "@/components/ui";

type Table = {
  name: string;
  columns: { name: string; type: string }[];
  versions: { job: string; snapshot: string; at?: string; rows?: number }[];
};
type Result = {
  state: string; error?: string; scannedBytes: number; engineMs?: number; costUsd: number;
  columns?: string[]; rows?: (string | null)[][]; truncated?: boolean;
};

function Console() {
  const params = useSearchParams();
  const [tables, setTables] = useState<{ database: string; tables: Table[] } | null>(null);
  const [sql, setSql] = useState(params.get("sql") ?? "");
  const [res, setRes] = useState<Result | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    api<{ database: string; tables: Table[] }>("GET", "/tables").then((t) => {
      setTables(t);
      if (!params.get("sql") && t.tables[0]) setSql(`SELECT * FROM "${t.tables[0].name}" LIMIT 50`);
    }, setError);
  }, [params]);

  async function run() {
    setRunning(true);
    setError(null);
    setRes(null);
    try {
      const { queryId } = await api<{ queryId: string }>("POST", "/query", { sql });
      for (;;) {
        const r = await api<Result>("GET", `/query/${queryId}`);
        if (!["QUEUED", "RUNNING"].includes(r.state)) {
          setRes(r);
          break;
        }
        await new Promise((ok) => setTimeout(ok, 1000));
      }
    } catch (e) {
      setError(e);
    } finally {
      setRunning(false);
    }
  }

  return (
    <div className="query">
      <aside aria-labelledby="tables-title">
        <h2 id="tables-title">Your tables</h2>
        {tables && <p className="muted small mono">{tables.database}</p>}
        {tables?.tables.length === 0 && <p className="muted">Upload a CSV to get your first table.</p>}
        {tables?.tables.map((t) => (
          <div key={t.name} className="table-entry">
            <button className="table-pick" onClick={() => setSql(`SELECT * FROM "${t.name}" LIMIT 50`)}>
              {t.name}
            </button>{" "}
            <Link href={`/table/?name=${encodeURIComponent(t.name)}`} className="small" aria-label={`Details for ${t.name}`}>
              details
            </Link>
            {t.versions.length > 0 && (
              <ol className="small version-picks" aria-label={`Versions of ${t.name}`}>
                {t.versions.map((v, i) => (
                  <li key={v.snapshot}>
                    <button
                      className="table-pick"
                      onClick={() => setSql(`SELECT * FROM "${t.name}" FOR VERSION AS OF ${v.snapshot} LIMIT 50`)}
                    >
                      v{i + 1}
                    </button>{" "}
                    <span className="muted">
                      {v.rows} rows · {fmtTime(v.at)}
                    </span>
                  </li>
                ))}
              </ol>
            )}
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
          </div>
        ))}
      </aside>
      <section>
        <h1>Query</h1>
        <p className="muted">
          Runs in Athena with temporary credentials that can only read your own tables. Each query is capped at 100 MB
          scanned. Pick a version under a table to query it as it was then.
        </p>
        <label htmlFor="sql" className="sr-only">SQL</label>
        <textarea
          id="sql"
          value={sql}
          onChange={(e) => setSql(e.target.value)}
          onKeyDown={(e) => (e.ctrlKey || e.metaKey) && e.key === "Enter" && run()}
          rows={7}
          spellCheck={false}
        />
        <div className="row">
          <button className="btn btn-black" onClick={run} disabled={running || !sql.trim()}>
            {running ? "Running in Athena…" : "Run query"}
          </button>
          {res ? (
            <span className="muted small" aria-live="polite">
              {res.state.toLowerCase()} · scanned {fmtBytes(res.scannedBytes)} · {res.engineMs ?? "–"} ms · ≈ $
              {res.costUsd.toFixed(6)}
            </span>
          ) : (
            <span className="muted small">Ctrl+Enter runs it too</span>
          )}
        </div>
        <ErrorBox error={error} />
        {res?.state === "FAILED" && <p role="alert" className="alert">{res.error}</p>}
        {res?.columns && (
          <div className="scroll" style={{ marginTop: 20 }}>
            <table className="data">
              <thead>
                <tr>{res.columns.map((c) => <th scope="col" key={c}>{c}</th>)}</tr>
              </thead>
              <tbody>
                {res.rows!.map((row, i) => (
                  <tr key={i}>{row.map((v, j) => <td key={j} className="clip">{v ?? <span className="muted">null</span>}</td>)}</tr>
                ))}
              </tbody>
            </table>
            {res.rows!.length === 0 && <p className="muted">The query ran and returned no rows.</p>}
            {res.truncated && <p className="muted small">Showing the first 500 rows.</p>}
          </div>
        )}
      </section>
    </div>
  );
}

export default function QueryPage() {
  return (
    <Suspense fallback={<p className="muted">Loading…</p>}>
      <Console />
    </Suspense>
  );
}
