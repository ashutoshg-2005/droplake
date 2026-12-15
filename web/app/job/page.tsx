"use client";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { api, fmtBytes, fmtTime, fmtUsd, secondsBetween } from "@/lib/client";
import { ErrorBox, Status } from "@/components/ui";
import { Icon, Line, STOPS, type StopState } from "@/components/line";

const ACTIVE = ["UPLOADING", "QUEUED", "RUNNING"];
const STATE: Record<string, StopState> = { SUCCEEDED: "done", RUNNING: "here", REDRIVEN: "here", FAILED: "failed" };
const WAREHOUSE_STATE: Record<string, StopState> = { LOADED: "done", LOADING: "here", FAILED: "failed" };

type Stage = { name: string; status: string; enteredAt?: string; exitedAt?: string; attempts: number; errors: { at: string; error: string; cause: string }[] };
type Column = { name: string; source: string; type: string; format?: string; ambiguous?: boolean; null_pct: number; bad_pct: number; distinct: number; min?: string; max?: string };
type Version = { job: string; snapshot: string; at?: string; rows?: number; filename?: string };
type Job = {
  job: string; user: string; filename: string; status: string; size?: number; createdAt?: string; finishedAt?: string;
  dbName?: string; tableName?: string; rowsTotal?: number; rowsCurated?: number; rowsQuarantined?: number; qualityScore?: number;
  snapshotId?: string; version?: { number: number | null; of: number; versions: Version[] };
  ticket?: { lines: { item: string; detail: string; usd: number }[]; totalUsd: number; basis: string };
  failure?: { error: string; cause: string } | null; timeline: Stage[];
  warehouse?: null | { status: "LOADING" | "LOADED" | "FAILED"; seconds?: number; run?: string; dpu?: number; at?: string; error?: string; cause?: string };
  report?: {
    encoding: string; delimiter: string; blank_lines: number; bad_cells: number; reconciled: boolean; quality_score: number;
    checks: Record<string, boolean>; columns: Column[]; quarantine_sample: [number, string, string][];
    scanned_bytes: number; athena_cost_usd: number; ctas_sql?: string; sql?: string[];
    version?: {
      snapshot: string; previous: string | null; added: string[]; missing: string[]; widened: string[];
      diff: { rows_added: number; rows_removed: number } | null;
    };
  } | null;
};

const querySql = (sql: string) => `/query/?sql=${encodeURIComponent(sql)}`;

/** Rows in one version and not the other, both ways, over the columns the two versions share. */
function changesSql(table: string, columns: string[], now: string, before: string) {
  const cols = columns.map((c) => `"${c}"`).join(", ");
  const side = (a: string, b: string) =>
    `SELECT ${cols} FROM "${table}" FOR VERSION AS OF ${a}\n  EXCEPT SELECT ${cols} FROM "${table}" FOR VERSION AS OF ${b}`;
  return `SELECT 'added' AS "change", d.* FROM (\n  ${side(now, before)}) d\nUNION ALL\nSELECT 'removed', d.* FROM (\n  ${side(before, now)}) d\nLIMIT 200`;
}

function Detail() {
  const params = useSearchParams();
  const router = useRouter();
  const id = params.get("id") ?? "";
  const q = "";
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState("");
  const [logs, setLogs] = useState<{ at: string; fn: string; msg: string }[] | null>(null);

  const load = useCallback(() => api<Job>("GET", `/jobs/${id}${q}`).then(setJob, setError), [id, q]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    // poll every 2 s while anything is still moving
    if (!job || (!ACTIVE.includes(job.status) && job.warehouse?.status !== "LOADING")) return;
    const t = setTimeout(load, 2000);
    return () => clearTimeout(t);
  }, [job, load]);

  async function act(name: string, method: string, path: string) {
    setBusy(name);
    setError(null);
    try {
      await api(method, `/jobs/${id}${path}${q}`);
      if (method === "DELETE") return router.push("/");
      setLogs(null);
      await load();
    } catch (e) {
      setError(e);
    } finally {
      setBusy("");
    }
  }

  async function loadLogs() {
    setBusy("logs");
    try {
      setLogs((await api<{ lines: { at: string; fn: string; msg: string }[] }>("GET", `/jobs/${id}/logs${q}`)).lines);
    } catch (e) {
      setError(e);
    } finally {
      setBusy("");
    }
  }

  if (!job) return error ? <ErrorBox error={error} /> : <p className="muted">Loading the job…</p>;
  const r = job.report;
  const done = !ACTIVE.includes(job.status);
  const stages = STOPS.map((s) => job.timeline.find((t) => t.name === s.name));
  const states = stages.map((s) => (s ? STATE[s.status] ?? "ahead" : "ahead"));
  // the warehouse load runs after the state machine: take its stop from job.warehouse when the timeline lacks it
  const wi = STOPS.findIndex((s) => s.name === "Warehouse");
  if (wi !== -1 && !stages[wi] && job.warehouse) states[wi] = WAREHOUSE_STATE[job.warehouse.status];
  const notes = stages.map((s) => {
    if (!s) return undefined;
    const secs = s.status === "SUCCEEDED" ? secondsBetween(s.enteredAt, s.exitedAt) : undefined;
    const t = s.attempts > 1 ? `${s.attempts} tries` : "";
    return [secs != null && `${secs.toFixed(1)} s`, s.status === "REDRIVEN" && "redriven", t].filter(Boolean).join(" · ") || undefined;
  });
  if (wi !== -1 && !stages[wi] && job.warehouse?.status === "LOADED" && job.warehouse.seconds != null)
    notes[wi] = `${job.warehouse.seconds.toFixed(1)} s`;
  const at = states.findIndex((s) => s === "here");
  const failed = stages.filter((s) => s?.errors.length);
  const v = r?.version;
  const lastOfTable = !job.version || job.version.of <= 1;

  return (
    <>
      <Link href="/" className="back">
        <Icon name="back" /> All jobs
      </Link>
      <div className="row job-head">
        <h1>{job.filename}</h1>
        <Status value={job.status} />
      </div>
      <p className="muted">
        {fmtBytes(job.size)} · uploaded {fmtTime(job.createdAt)}
        {job.finishedAt && ` · took ${Math.round(secondsBetween(job.createdAt, job.finishedAt) ?? 0)} s`} ·{" "}
        <span className="mono">{job.job}</span>
      </p>
      {job.warehouse && (
        <p className={`small ${job.warehouse.status === "FAILED" ? "error-text" : "muted"}`}>
          <Link href="/warehouse/">Warehouse</Link>:{" "}
          {job.warehouse.status === "LOADED"
            ? `loaded${job.warehouse.seconds != null ? ` in ${job.warehouse.seconds.toFixed(0)} s` : ""}`
            : job.warehouse.status === "LOADING"
              ? "loading…"
              : `load failed${job.warehouse.error ? `: ${job.warehouse.error}` : ""}`}
        </p>
      )}

      <section className="panel" aria-labelledby="line-title" style={{ marginTop: 24 }}>
        <h2 id="line-title" className="sr-only">Pipeline</h2>
        {at !== -1 && (
          <p className="announce" aria-live="polite">
            Now at {STOPS[at].name}
            {at < STOPS.length - 1 && <span className="muted-on-yellow">· next: {STOPS[at + 1].name}</span>}
          </p>
        )}
        {at !== -1 && <p className="muted">{STOPS[at].what}</p>}
        {job.timeline.length === 0 && !job.failure && (
          <p className="muted">{job.status === "UPLOADING" ? "Waiting for the file to reach S3." : "Waiting for the pipeline to pick this up."}</p>
        )}
        <Line states={states} notes={notes} train={at !== -1 ? "your file" : undefined} label={`Pipeline stops for ${job.filename}`} />
        {failed.length > 0 && (
          <div className="stage-errors">
            {failed.map((s) =>
              s!.errors.map((e, i) => (
                <p key={`${s!.name}${i}`}>
                  <b>{s!.name}</b> {e.error}: {e.cause.slice(0, 300)}
                </p>
              )),
            )}
          </div>
        )}
      </section>

      {job.failure && (
        <div className="alert" role="alert">
          Stopped with {job.failure.error}. Redrive resumes from the failed stop; replay starts again from the upload.
          <pre>{job.failure.cause}</pre>
        </div>
      )}

      <div className="actions">
        {job.status === "FAILED" && (
          <button className="btn btn-black" disabled={!!busy} onClick={() => act("redrive", "POST", "/redrive")}>
            {busy === "redrive" ? "Redriving…" : "Redrive from the failed stop"}
          </button>
        )}
        {job.status === "READY" && (
          <Link className="btn btn-black" href={`/query/?sql=${encodeURIComponent(`SELECT * FROM "${job.tableName}" LIMIT 50`)}`}>
            Query this table <Icon name="arrow" />
          </Link>
        )}
        <Link className="btn btn-line" href={`/lineage/?id=${id}`}>
          Lineage
        </Link>
        {done && (
          <button className="btn btn-line" disabled={!!busy} onClick={() => act("replay", "POST", "/replay")}>
            {busy === "replay" ? "Starting…" : "Replay from the upload"}
          </button>
        )}
        {done && (
          <button
            className="btn btn-danger"
            disabled={!!busy}
            onClick={() =>
              confirm(
                lastOfTable
                  ? "Delete the upload, the table and the report? This can't be undone."
                  : "Delete this version's upload and report? The table and its other versions stay. This can't be undone.",
              ) && act("delete", "DELETE", "")
            }
          >
            {busy === "delete" ? "Deleting…" : "Delete"}
          </button>
        )}
      </div>
      <ErrorBox error={error} />

      {job.version && v && (
        <section aria-labelledby="version-title">
          <h2 id="version-title">
            Version {job.version.number} of <span className="mono">{job.tableName}</span>
          </h2>
          {!v.previous ? (
            <p className="muted">
              The first version. Upload another file called {job.filename} and it becomes version 2; this one stays
              queryable.
            </p>
          ) : v.diff ? (
            <>
              <p className="changes">
                <span><b>+{v.diff.rows_added}</b> {v.diff.rows_added === 1 ? "row" : "rows"} added</span>
                <span><b>−{v.diff.rows_removed}</b> {v.diff.rows_removed === 1 ? "row" : "rows"} removed</span>
                {v.added.length > 0 && <span>new columns <b className="mono">{v.added.join(", ")}</b></span>}
                {v.missing.length > 0 && <span>not in this file, left empty <b className="mono">{v.missing.join(", ")}</b></span>}
                {v.widened.length > 0 && <span>kept the table&apos;s wider type <b className="mono">{v.widened.join(", ")}</b></span>}
              </p>
              <p className="muted small">
                Compared with the previous version over the columns both have. An edited row counts as one removed and one
                added.
              </p>
            </>
          ) : (
            <p className="muted">This version shares no columns with the one before, so there is nothing to compare row by row.</p>
          )}
          <ol className="versions" aria-label={`Versions of ${job.tableName}`}>
            {job.version.versions.map((x, i) => (
              <li key={x.snapshot}>
                <Link
                  href={querySql(`SELECT * FROM "${job.tableName}" FOR VERSION AS OF ${x.snapshot} LIMIT 50`)}
                  aria-current={x.job === job.job ? "true" : undefined}
                >
                  <b>v{i + 1}</b> {x.rows} rows · {fmtTime(x.at)}
                </Link>
              </li>
            ))}
          </ol>
          {v.previous && v.diff && (
            <div className="actions">
              <Link
                className="btn btn-line btn-small"
                href={querySql(
                  changesSql(job.tableName!, r!.columns.map((c) => c.name).filter((c) => !v.added.includes(c)), v.snapshot, v.previous),
                )}
              >
                Query the changed rows <Icon name="arrow" />
              </Link>
            </div>
          )}
        </section>
      )}

      {r && (
        <>
          <h2>What arrived</h2>
          <div className="tally">
            <p
              className="sum"
              aria-label={`${job.rowsTotal} rows in equals ${job.rowsCurated} curated plus ${job.rowsQuarantined} quarantined`}
            >
              <span><b>{job.rowsTotal ?? "–"}</b> rows in</span>
              <span className="op">=</span>
              <span><b>{job.rowsCurated ?? "–"}</b> in the table</span>
              <span className="op">+</span>
              <span><b>{job.rowsQuarantined ?? "–"}</b> quarantined</span>
            </p>
            <p className="tally-row">
              <span>Quality <b>{r.quality_score}%</b></span>
              <span>Cells that failed their type <b>{r.bad_cells}</b></span>
              <span>Athena scanned <b>{fmtBytes(r.scanned_bytes)}</b> for <b>${r.athena_cost_usd.toFixed(5)}</b></span>
            </p>
            <ul className="checks">
              {Object.entries(r.checks).map(([k, ok]) => (
                <li key={k} className={ok ? "yes" : "no"}>
                  <Icon name={ok ? "check" : "cross"} size={14} />
                  <span className="sr-only">{ok ? "Passed:" : "Failed:"}</span> {k.replace(/_/g, " ")}
                </li>
              ))}
            </ul>
          </div>
          <p className="muted small">
            Read as {r.encoding}, delimiter {JSON.stringify(r.delimiter)}, {r.blank_lines} blank lines skipped. Table{" "}
            <span className="mono">{job.dbName}.{job.tableName}</span>
          </p>

          {job.ticket && (
            <>
              <h3>Fare for this run</h3>
              <div className="ticket">
                <p className="ticket-head">
                  <span>DropLake · single journey</span>
                  <span className="mono">{job.job.slice(0, 8)}</span>
                </p>
                <div className="scroll">
                  <table>
                    <tbody>
                      {job.ticket.lines.map((l) => (
                        <tr key={l.item}>
                          <th scope="row">{l.item}</th>
                          <td className="muted">{l.detail}</td>
                          <td className="num mono">{fmtUsd(l.usd)}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr>
                        <th scope="row">Total</th>
                        <td>
                          {job.ticket.totalUsd > 0 && `${Math.floor(0.01 / job.ticket.totalUsd).toLocaleString()} runs like this per US cent`}
                        </td>
                        <td className="num mono">{fmtUsd(job.ticket.totalUsd)}</td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
                <p className="basis small muted">
                  {job.ticket.basis} Measured from this run: Lambda time and API calls, Athena bytes, Step Functions
                  transitions.
                </p>
              </div>
            </>
          )}

          <h3>Columns</h3>
          <div className="scroll">
            <table className="data">
              <thead>
                <tr>
                  <th scope="col">Column</th><th scope="col">Original header</th><th scope="col">Type</th><th scope="col" className="num">Null %</th>
                  <th scope="col" className="num">Bad %</th><th scope="col" className="num">Distinct</th><th scope="col">Min</th><th scope="col">Max</th>
                </tr>
              </thead>
              <tbody>
                {r.columns.map((c) => (
                  <tr key={c.name}>
                    <td className="mono">{c.name}</td>
                    <td>{c.source}</td>
                    <td>
                      {c.type}
                      {c.format && <span className="muted small"> {c.format}</span>}
                      {c.ambiguous && <span className="flag" title="Could be day-first or month-first; read as day-first">ambiguous</span>}
                    </td>
                    <td className="num">{c.null_pct}</td>
                    <td className={`num ${c.bad_pct > 0 ? "error-text" : ""}`}>{c.bad_pct}</td>
                    <td className="num">{c.distinct}</td>
                    <td className="clip">{c.min ?? "–"}</td>
                    <td className="clip">{c.max ?? "–"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {r.quarantine_sample.length > 0 && (
            <>
              <h3>Quarantined rows</h3>
              <p className="small">
                <Link href="/rejected/">All rejected rows</Link>
              </p>
              <div className="scroll">
                <table className="data">
                  <thead>
                    <tr><th scope="col" className="num">Line</th><th scope="col">Reason</th><th scope="col">Raw</th></tr>
                  </thead>
                  <tbody>
                    {r.quarantine_sample.map(([line, reason, raw]) => (
                      <tr key={line}>
                        <td className="num">{line}</td><td>{reason}</td><td className="mono clip">{raw}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          <details>
            <summary>The SQL that built this version</summary>
            <pre>{r.sql ? r.sql.join(";\n\n") : r.ctas_sql}</pre>
          </details>
        </>
      )}

      <h2>Logs</h2>
      {logs === null ? (
        <button className="btn btn-line btn-small" disabled={!!busy} onClick={loadLogs}>
          {busy === "logs" ? "Searching CloudWatch Logs…" : "Load logs for this job"}
        </button>
      ) : logs.length === 0 ? (
        <p className="muted">No log lines yet. New logs can take a minute to become searchable.</p>
      ) : (
        <pre className="logs">
          {logs.map((l) => `${l.at}  ${l.fn.padEnd(20)} ${l.msg.trim()}`).join("\n")}
        </pre>
      )}
    </>
  );
}

export default function JobPage() {
  return (
    <Suspense fallback={<p className="muted">Loading the job…</p>}>
      <Detail />
    </Suspense>
  );
}
