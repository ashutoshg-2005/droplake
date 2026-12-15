"use client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { api, fmtBytes, fmtTime } from "@/lib/client";
import { ErrorBox, Status } from "@/components/ui";
import { Icon } from "@/components/line";

type Snapshot = {
  id: string; parent: string | null; at: string; operation: string; version: number | null;
  addedRecords: number | null; deletedRecords: number | null; totalRecords: number | null; totalDataFiles: number | null; totalBytes: number | null;
};
type Table = {
  name: string; database: string; location: string; createdAt: string; format: string; formatVersion?: number | string;
  currentSnapshot?: string; partitioning: string[]; properties?: Record<string, string>; columns: { name: string; type: string }[];
  versions: { job: string; snapshot: string; at: string; rows: number; filename: string }[];
  snapshots: Snapshot[];
  warehouse: null | { table: string; job: string; status: string; seconds?: number; run?: string; at?: string; error?: string; cause?: string };
};

const querySql = (sql: string) => `/query/?sql=${encodeURIComponent(sql)}`;

function Detail() {
  const name = useSearchParams().get("name") ?? "";
  const [t, setT] = useState<Table | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    api<Table>("GET", `/tables/${encodeURIComponent(name)}`).then(setT, setError);
  }, [name]);

  if (!t) return error ? <ErrorBox error={error} /> : <p className="muted">Loading the table…</p>;
  const current = t.snapshots.find((s) => s.id === t.currentSnapshot) ?? t.snapshots[t.snapshots.length - 1];
  const w = t.warehouse;

  return (
    <>
      <Link href="/lake/#zone-curated" className="back">
        <Icon name="back" /> All tables
      </Link>
      <div className="row job-head">
        <h1>{t.name}</h1>
        <span className="plate">{t.format}</span>
      </div>
      <p className="muted">
        <span className="mono">{t.database}.{t.name}</span> · created {fmtTime(t.createdAt)}
      </p>
      <div className="actions">
        <Link className="btn btn-black" href={querySql(`SELECT * FROM "${t.name}" LIMIT 50`)}>
          Query this table <Icon name="arrow" />
        </Link>
      </div>

      <h2>Columns</h2>
      <div className="scroll">
        <table className="data">
          <thead>
            <tr><th scope="col">Column</th><th scope="col">Type</th></tr>
          </thead>
          <tbody>
            {t.columns.map((c) => (
              <tr key={c.name}><td className="mono">{c.name}</td><td>{c.type}</td></tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2>Versions</h2>
      {t.versions.length === 0 ? (
        <p className="muted">No versions recorded. Tables written before versioning have only their latest data.</p>
      ) : (
        <div className="scroll">
          <table className="data">
            <thead>
              <tr>
                <th scope="col">Version</th><th scope="col">File</th><th scope="col" className="num">Rows</th>
                <th scope="col">Written</th><th scope="col"><span className="sr-only">Query</span></th>
              </tr>
            </thead>
            <tbody>
              {/* oldest first, so position + 1 is the version; the snapshot's own number wins when present */}
              {t.versions.map((v, i) => (
                <tr key={v.snapshot}>
                  <td><b>v{t.snapshots.find((s) => s.id === v.snapshot)?.version ?? i + 1}</b></td>
                  <td><Link href={`/job/?id=${v.job}`}>{v.filename}</Link></td>
                  <td className="num">{v.rows?.toLocaleString() ?? "–"}</td>
                  <td>{fmtTime(v.at)}</td>
                  <td>
                    <Link href={querySql(`SELECT * FROM "${t.name}" FOR VERSION AS OF ${v.snapshot} LIMIT 50`)}>
                      Query this version
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {t.snapshots.length > 0 && (
        <>
          <h2>Iceberg snapshots</h2>
          <p className="muted">
            Each upload makes two snapshots: a delete that clears the previous rows, then an append that writes the new
            file. Only appends are versions you can query.
          </p>
          <div className="scroll">
            <table className="data">
              <thead>
                <tr>
                  <th scope="col">Snapshot</th><th scope="col">Operation</th><th scope="col">Version</th>
                  <th scope="col" className="num">Added</th><th scope="col" className="num">Deleted</th>
                  <th scope="col" className="num">Total rows</th><th scope="col" className="num">Data files</th>
                  <th scope="col" className="num">Size</th><th scope="col">At</th>
                </tr>
              </thead>
              <tbody>
                {t.snapshots.map((s) => (
                  <tr key={s.id}>
                    <td className="mono">{s.id}</td>
                    <td>{s.operation}</td>
                    <td>{s.version != null ? `v${s.version}` : ""}</td>
                    <td className="num">{s.addedRecords?.toLocaleString() ?? "–"}</td>
                    <td className="num">{s.deletedRecords?.toLocaleString() ?? "–"}</td>
                    <td className="num">{s.totalRecords?.toLocaleString() ?? "–"}</td>
                    <td className="num">{s.totalDataFiles ?? "–"}</td>
                    <td className="num">{fmtBytes(s.totalBytes ?? undefined)}</td>
                    <td>{fmtTime(s.at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      <h2>Storage</h2>
      <dl className="facts">
        <dt>Location</dt>
        <dd className="mono">{t.location}</dd>
        {current && (
          <>
            <dt>Data files</dt>
            <dd>{current.totalDataFiles ?? "–"}</dd>
            <dt>Total size</dt>
            <dd>{fmtBytes(current.totalBytes ?? undefined)}</dd>
          </>
        )}
        <dt>Partitioning</dt>
        <dd>{t.partitioning.length ? <span className="mono">{t.partitioning.join(", ")}</span> : "none: small tables read faster as a few files"}</dd>
        {t.formatVersion != null && (
          <>
            <dt>Format version</dt>
            <dd>{t.formatVersion}</dd>
          </>
        )}
      </dl>
      {t.properties && Object.keys(t.properties).length > 0 && (
        <details>
          <summary>Table properties</summary>
          <dl className="facts small">
            {Object.entries(t.properties).map(([k, v]) => (
              <div key={k} style={{ display: "contents" }}>
                <dt className="mono">{k}</dt>
                <dd className="mono">{v}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}

      <h2>Warehouse copy</h2>
      {!w ? (
        <p className="muted">Not loaded into the warehouse yet.</p>
      ) : (
        <>
          <p className="row" style={{ justifyContent: "flex-start" }}>
            <Status value={w.status} />
            <span className="mono">{w.table}</span>
            <span className="muted">
              {w.seconds != null && `${w.seconds.toFixed(0)} s · `}
              {fmtTime(w.at)} · from <Link href={`/job/?id=${w.job}`}>this upload</Link>
            </span>
          </p>
          {w.error && (
            <div role="alert" className="alert">
              {w.error}
              {w.cause && <pre>{w.cause}</pre>}
            </div>
          )}
        </>
      )}
      <p>
        <Link href="/warehouse/" className="text-link">Open the warehouse</Link>
      </p>
    </>
  );
}

export default function TablePage() {
  return (
    <Suspense fallback={<p className="muted">Loading the table…</p>}>
      <Detail />
    </Suspense>
  );
}
