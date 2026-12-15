"use client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { api, fmtBytes, fmtTime } from "@/lib/client";
import { ErrorBox, Status } from "@/components/ui";
import { Icon } from "@/components/line";

// The fields of GET /jobs/{id} this page reads; older jobs may lack any of them.
type Job = {
  job: string; user: string; filename: string; status: string; size?: number; createdAt?: string;
  dbName?: string; tableName?: string; rowsTotal?: number; rowsCurated?: number; rowsQuarantined?: number; qualityScore?: number;
  snapshotId?: string; version?: { number: number | null; of: number };
  report?: { encoding?: string; delimiter?: string; version?: { snapshot?: string } } | null;
  warehouse?: null | { status: string; seconds?: number; run?: string; dpu?: number; at?: string; error?: string; cause?: string };
};

type State = "done" | "here" | "failed" | "ahead";
const WORDS: Record<State, string> = { done: "Done", here: "In progress", failed: "Failed", ahead: "Not yet" };

function Stop({ name, state, children, spur }: { name: string; state: State; children: React.ReactNode; spur?: React.ReactNode }) {
  return (
    <li className={state}>
      <span className="dot" aria-hidden="true">
        {state === "done" && <Icon name="check" />}
        {state === "failed" && <Icon name="cross" />}
      </span>
      <div className="route-body">
        <h3 className="stop-name">{name}</h3>
        <span className="sr-only">{WORDS[state]}. </span>
        {children}
        {spur}
      </div>
    </li>
  );
}

function Lineage() {
  const params = useSearchParams();
  const id = params.get("id") ?? "";
  const q = "";
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    api<Job>("GET", `/jobs/${id}${q}`).then(setJob, setError);
  }, [id, q]);

  if (!job) return error ? <ErrorBox error={error} /> : <p className="muted">Loading the lineage…</p>;
  const r = job.report;
  const w = job.warehouse;
  const snapshot = job.snapshotId ?? r?.version?.snapshot;
  const jobHref = `/job/?id=${job.job}`;

  // a stop is done when its output exists; the first missing one on a failed job is where it stopped
  const have = [true, !!r, !!snapshot, job.qualityScore != null];
  const states: State[] = have.map((h) => (h ? "done" : "ahead"));
  const gap = have.indexOf(false);
  if (job.status === "FAILED" && gap !== -1) states[gap] = "failed";
  const ws: State = w?.status === "LOADED" ? "done" : w?.status === "LOADING" ? "here" : w?.status === "FAILED" ? "failed" : "ahead";
  const reconciled =
    job.rowsTotal != null && job.rowsCurated != null && job.rowsQuarantined != null
      ? job.rowsTotal === job.rowsCurated + job.rowsQuarantined
      : null;

  return (
    <>
      <Link href={jobHref} className="back">
        <Icon name="back" /> The job
      </Link>
      <div className="row job-head">
        <h1>Lineage of {job.filename}</h1>
        <Status value={job.status} />
      </div>
      <p className="muted">Where this file went, from your upload to the warehouse, and what each step kept.</p>

      <section className="panel" aria-labelledby="path-title" style={{ marginTop: 24 }}>
        <h2 id="path-title" className="sr-only">Path of the file</h2>
        <div className="route lineage" style={{ "--stops": 5 } as React.CSSProperties}>
          <ol aria-label={`Path of ${job.filename}`}>
            <Stop name="Upload" state={states[0]}>
              <span className="stop-note">{job.filename}</span>
              <span className="stop-note mono" title={`raw/${job.user}/${job.job}/source.csv`}>raw/…/source.csv</span>
              <span className="stop-note">{fmtBytes(job.size)} · {fmtTime(job.createdAt)}</span>
            </Stop>
            <Stop
              name="Standardize"
              state={states[1]}
              spur={
                job.rowsQuarantined != null && (
                  <div className={`spur ${job.rowsQuarantined ? "has" : ""}`}>
                    <span className="dot" aria-hidden="true" />
                    <span>
                      <b>Quarantine</b>
                      <span className="stop-note">
                        {job.rowsQuarantined.toLocaleString()} {job.rowsQuarantined === 1 ? "row" : "rows"}
                        {job.rowsQuarantined > 0 && (
                          <>
                            {" · "}
                            <Link href={`/rejected/#r-${job.job}`}>see them</Link>
                          </>
                        )}
                      </span>
                    </span>
                  </div>
                )
              }
            >
              {r?.encoding && <span className="stop-note">{r.encoding}, delimiter <span className="mono">{JSON.stringify(r.delimiter)}</span></span>}
              {job.rowsCurated != null && <span className="stop-note">{job.rowsCurated.toLocaleString()} rows good</span>}
            </Stop>
            <Stop name="Iceberg table" state={states[2]}>
              {job.tableName && (
                <span className="stop-note">
                  <Link href={`/table/?name=${encodeURIComponent(job.tableName)}`} className="mono">{job.tableName}</Link>
                </span>
              )}
              {job.version?.number != null && <span className="stop-note">version {job.version.number} of {job.version.of}</span>}
              {snapshot && <span className="stop-note mono snap">{snapshot}</span>}
            </Stop>
            <Stop name="Quality report" state={states[3]}>
              {job.qualityScore != null && <span className="stop-note">quality {job.qualityScore}%</span>}
              <span className="stop-note"><Link href={jobHref}>read the report</Link></span>
            </Stop>
            <Stop name="Warehouse" state={ws}>
              {job.dbName && job.tableName && <span className="stop-note">Aurora table <span className="mono">{job.dbName}.{job.tableName}</span></span>}
              <span className="stop-note">
                {!w ? "not loaded" : w.status === "LOADED" ? `loaded${w.seconds != null ? ` in ${w.seconds.toFixed(0)} s` : ""}` : w.status === "LOADING" ? "loading…" : `load failed${w.error ? `: ${w.error}` : ""}`}
              </span>
              <span className="stop-note"><Link href="/warehouse/">open the warehouse</Link></span>
            </Stop>
          </ol>
        </div>
      </section>

      {job.rowsTotal != null && (
        <>
          <h2>Every row accounted for</h2>
          <div className="tally">
            <p
              className="sum"
              aria-label={`${job.rowsTotal} rows in equals ${job.rowsCurated ?? "unknown"} in the table plus ${job.rowsQuarantined ?? "unknown"} quarantined`}
            >
              <span><b>{job.rowsTotal.toLocaleString()}</b> rows in</span>
              <span className="op">=</span>
              <span><b>{job.rowsCurated?.toLocaleString() ?? "–"}</b> in the table</span>
              <span className="op">+</span>
              <span><b>{job.rowsQuarantined?.toLocaleString() ?? "–"}</b> quarantined</span>
            </p>
            {reconciled != null && (
              <ul className="checks">
                <li className={reconciled ? "yes" : "no"}>
                  <Icon name={reconciled ? "check" : "cross"} size={14} />
                  {reconciled ? "The counts reconcile." : "The counts do not add up."}
                </li>
              </ul>
            )}
          </div>
        </>
      )}
    </>
  );
}

export default function LineagePage() {
  return (
    <Suspense fallback={<p className="muted">Loading the lineage…</p>}>
      <Lineage />
    </Suspense>
  );
}
