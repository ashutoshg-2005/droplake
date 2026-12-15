"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { api, download, fmtTime } from "@/lib/client";
import { ErrorBox } from "@/components/ui";

type Rejected = {
  jobs: { job: string; filename: string; at: string; count: number; key: string; rows: { line: number; reason: string; raw: string }[] }[];
  reasons: [string, number][];
};

export default function RejectedPage() {
  const [data, setData] = useState<Rejected | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    api<Rejected>("GET", "/rejected").then(setData, setError);
  }, []);

  if (!data) return error ? <ErrorBox error={error} /> : <p className="muted">Loading rejected rows…</p>;
  const total = data.jobs.reduce((n, j) => n + j.count, 0);

  return (
    <>
      <h1>Rejected rows</h1>
      <p className="muted">
        Rows the pipeline set aside instead of guessing: they had a different number of fields than the header. They
        never reach the table.
      </p>
      {data.jobs.length === 0 ? (
        <p>No rejected rows. Every row of every upload fit its header.</p>
      ) : (
        <>
          <h2>Why, across {total.toLocaleString()} {total === 1 ? "row" : "rows"}</h2>
          <div className="scroll">
            <table className="data">
              <thead>
                <tr><th scope="col">Reason</th><th scope="col" className="num">Rows</th></tr>
              </thead>
              <tbody>
                {data.reasons.map(([reason, n]) => (
                  <tr key={reason}><td>{reason}</td><td className="num">{n.toLocaleString()}</td></tr>
                ))}
              </tbody>
            </table>
          </div>

          {data.jobs.map((j) => (
            <JobSection key={j.job} j={j} />
          ))}
        </>
      )}
    </>
  );
}

function JobSection({ j }: { j: Rejected["jobs"][number] }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function get(key: string) {
    setBusy(true);
    setError(null);
    try {
      await download(key);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby={`r-${j.job}`}>
      <h2 id={`r-${j.job}`}>
        <Link href={`/job/?id=${j.job}`}>{j.filename}</Link>
      </h2>
      <p className="muted">
        {j.count.toLocaleString()} {j.count === 1 ? "row" : "rows"} set aside · {fmtTime(j.at)}
        {j.rows.length < j.count && ` · showing the first ${j.rows.length}`}
      </p>
      <div className="scroll">
        <table className="data">
          <thead>
            <tr><th scope="col" className="num">Line</th><th scope="col">Reason</th><th scope="col">Raw text</th></tr>
          </thead>
          <tbody>
            {j.rows.map((r) => (
              <tr key={r.line}>
                <td className="num">{r.line}</td>
                <td>{r.reason}</td>
                <td className="mono wraptext">{r.raw}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="actions">
        <button className="btn btn-line btn-small" disabled={busy} onClick={() => get(j.key)}>
          {busy ? "Signing…" : `Download all ${j.count.toLocaleString()} rows`}
        </button>
      </div>
      <ErrorBox error={error} />
    </section>
  );
}
