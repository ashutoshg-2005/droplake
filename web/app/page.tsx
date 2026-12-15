"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, fmtBytes, fmtTime, uploadToS3 } from "@/lib/client";
import { ErrorBox, Status } from "@/components/ui";
import { Icon } from "@/components/line";

const MAX = 100 * 1024 * 1024;
const ACTIVE = ["UPLOADING", "QUEUED", "RUNNING"];

type Job = {
  job: string; user: string; filename: string; status: string; size?: number; createdAt?: string;
  rowsCurated?: number; rowsQuarantined?: number; qualityScore?: number; columnCount?: number;
};

export default function Home() {
  const router = useRouter();
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [pct, setPct] = useState<number | null>(null);
  const [drag, setDrag] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const input = useRef<HTMLInputElement>(null);

  const load = useCallback(
    () => api<{ jobs: Job[] }>("GET", "/jobs").then((r) => setJobs(r.jobs), setError),
    [],
  );

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!jobs?.some((j) => ACTIVE.includes(j.status))) return;
    const t = setTimeout(load, 3000);
    return () => clearTimeout(t);
  }, [jobs, load]);

  async function send(file?: File) {
    if (!file) return;
    setError(null);
    if (file.size === 0 || file.size > MAX) return setError(new Error("That file is empty or over 100 MB. Pick a CSV between 1 byte and 100 MB."));
    try {
      setPct(0);
      const r = await api<{ job: string; upload: { url: string; fields: Record<string, string> } }>("POST", "/uploads", {
        filename: file.name,
        size: file.size,
      });
      await uploadToS3(r.upload, file, setPct);
      router.push(`/job/?id=${r.job}`);
    } catch (e) {
      setError(e);
      setPct(null);
    }
  }

  return (
    <>
      <section
        aria-labelledby="upload-title"
        className={`platform ${drag ? "over" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDrag(true);
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDrag(false);
          send(e.dataTransfer.files[0]);
        }}
      >
        <h1 id="upload-title">Put a CSV on the line</h1>
        <p>
          Any delimiter, any encoding, up to 100 MB. Messy is fine: rows that don't fit go to quarantine with a reason,
          and every column gets a type.
        </p>
        <input ref={input} id="file" type="file" accept=".csv,.tsv,.txt,text/csv" hidden onChange={(e) => send(e.target.files?.[0])} />
        <div className="actions">
          <button className="btn btn-black" onClick={() => input.current?.click()} disabled={pct !== null}>
            Choose a CSV <Icon name="arrow" />
          </button>
          <span>or drop it anywhere on this panel</span>
        </div>
        {pct !== null && (
          <div className="progress">
            <p className="progress-label" aria-live="polite">{pct < 100 ? `Uploading to S3: ${pct}%` : "Uploaded. Starting the pipeline…"}</p>
            <div className="progress-track" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Upload progress">
              <div className="progress-fill" style={{ width: `${pct}%` }} />
            </div>
          </div>
        )}
        <ErrorBox error={error} />
      </section>

      <section aria-labelledby="jobs-title">
        <div className="row">
          <h2 id="jobs-title">Your jobs</h2>
        </div>
        {jobs === null ? (
          error ? null : <p className="muted">Loading your jobs…</p>
        ) : jobs.length === 0 ? (
          <p className="muted">
            No jobs yet. Upload any CSV above, or try <span className="mono">samples/messy_students.csv</span> from the repo to
            see quarantine at work.
          </p>
        ) : (
          <div className="scroll">
            <table className="data">
              <thead>
                <tr>
                  <th scope="col">File</th>
                  <th scope="col">Status</th>
                  <th scope="col" className="num">Size</th>
                  <th scope="col" className="num">Rows</th>
                  <th scope="col" className="num">Quarantined</th>
                  <th scope="col" className="num">Quality</th>
                  <th scope="col">Uploaded</th>
                </tr>
              </thead>
              <tbody>
                {jobs.map((j) => (
                  <tr key={j.job}>
                    <td>
                      <Link href={`/job/?id=${j.job}`}>{j.filename}</Link>
                    </td>
                    <td>
                      <Status value={j.status} />
                    </td>
                    <td className="num">{fmtBytes(j.size)}</td>
                    <td className="num">{j.rowsCurated ?? "–"}</td>
                    <td className="num">{j.rowsQuarantined ?? "–"}</td>
                    <td className="num">{j.qualityScore != null ? `${j.qualityScore}%` : "–"}</td>
                    <td>{fmtTime(j.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
