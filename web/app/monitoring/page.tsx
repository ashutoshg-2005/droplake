"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { api, fmtTime } from "@/lib/client";
import { ErrorBox, Status } from "@/components/ui";

type Load = { job: string; filename: string; table: string; finishedAt: string; status: string; seconds?: number; run?: string; dpu?: number; at?: string; error?: string; cause?: string };

export default function MonitoringPage() {
  const [m, setM] = useState<{ mine: Load[] } | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    api<{ mine: Load[] }>("GET", "/monitoring").then(setM, setError);
  }, []);

  if (!m) return error ? <ErrorBox error={error} /> : <p className="muted">Loading monitoring…</p>;

  return (
    <>
      <h1>Your warehouse loads</h1>
      <p className="muted">
        After each run a Glue job copies the table into the warehouse. For the pipeline runs themselves, see{" "}
        <Link href="/health/">Health</Link>.
      </p>
      {m.mine.length === 0 ? (
        <p className="muted">No loads yet.</p>
      ) : (
        <div className="scroll">
          <table className="data">
            <thead>
              <tr>
                <th scope="col">File</th><th scope="col">Table</th><th scope="col">Status</th>
                <th scope="col" className="num">Seconds</th><th scope="col">Finished</th>
              </tr>
            </thead>
            <tbody>
              {m.mine.map((l) => (
                <tr key={l.job}>
                  <td><Link href={`/job/?id=${l.job}`}>{l.filename}</Link></td>
                  <td className="mono">{l.table}</td>
                  <td>
                    <Status value={l.status} />
                    {l.error && <div className="small error-text">{l.error}</div>}
                  </td>
                  <td className="num">{l.seconds != null ? l.seconds.toFixed(0) : "–"}</td>
                  <td>{fmtTime(l.finishedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

    </>
  );
}
