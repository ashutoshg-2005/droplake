"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { api, download, fmtBytes, fmtTime } from "@/lib/client";
import { ErrorBox } from "@/components/ui";

type Obj = { key: string; path: string; size: number; modified: string; job: string | null; filename: string | null; dataset: string | null };
type Zone = { zone: string; prefix: string; expiresDays: number | null; count: number; bytes: number; objects: Obj[] };

const ORDER = ["raw", "staged", "quarantine", "curated", "reports"];
const ABOUT: Record<string, [string, string]> = {
  raw: ["Raw", "Your upload as sent."],
  staged: ["Staged", "A clean UTF-8 copy that Athena reads. Deleted when the run finishes."],
  quarantine: ["Quarantine", "Rows with the wrong number of fields, set aside instead of guessed."],
  curated: ["Curated", "Iceberg table files: Parquet data and metadata JSON. One table per dataset."],
  reports: ["Reports", "The quality report, quality.json, for each job."],
};
const NO_DOWNLOAD = new Set(["staged"]);

function kept(z: Zone) {
  if (z.expiresDays != null) return `kept ${z.expiresDays} ${z.expiresDays === 1 ? "day" : "days"}`;
  return z.zone === "curated" ? "kept until deleted (Iceberg VACUUM keeps 30 days of versions)" : "kept until deleted";
}

export default function LakePage() {
  const [lake, setLake] = useState<{ bucket: string; zones: Zone[] } | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    api<{ bucket: string; zones: Zone[] }>("GET", "/lake").then(setLake, setError);
  }, []);

  if (!lake) return error ? <ErrorBox error={error} /> : <p className="muted">Loading the lake…</p>;
  const zones = ORDER.map((n) => lake.zones.find((z) => z.zone === n)).filter((z): z is Zone => !!z);

  return (
    <>
      <h1>Lake</h1>
      <p className="muted">
        Every file the pipeline keeps for you, by zone, in the order a file passes through them. Bucket{" "}
        <span className="mono">{lake.bucket}</span>.
      </p>

      <nav className="route" aria-label="Lake zones" style={{ "--stops": zones.length } as React.CSSProperties}>
        <ol>
          {zones.map((z) => (
            <li key={z.zone}>
              <span className={`dot ${z.count ? "full" : ""}`} aria-hidden="true" />
              <div className="route-body">
                <a href={`#zone-${z.zone}`} className="stop-name">{ABOUT[z.zone]?.[0] ?? z.zone}</a>
                <span className="stop-note">
                  {z.count} {z.count === 1 ? "object" : "objects"} · {fmtBytes(z.bytes)}
                </span>
              </div>
            </li>
          ))}
        </ol>
      </nav>

      {zones.map((z) => (
        <ZoneSection key={z.zone} z={z} />
      ))}
    </>
  );
}

function ZoneSection({ z }: { z: Zone }) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<unknown>(null);
  const curated = z.zone === "curated";
  // group by job, or by dataset in curated (path is datasets/<dataset>/data|metadata/...)
  const groups = new Map<string, Obj[]>();
  for (const o of z.objects) {
    const g = (curated ? o.dataset : o.job) ?? "";
    groups.set(g, [...(groups.get(g) ?? []), o]);
  }

  async function get(key: string) {
    setBusy(key);
    setError(null);
    try {
      await download(key);
    } catch (e) {
      setError(e);
    } finally {
      setBusy("");
    }
  }

  const id = `zone-${z.zone}`;
  return (
    <section aria-labelledby={id}>
      <h2 id={id}>
        {ABOUT[z.zone]?.[0] ?? z.zone} <span className="plate">{kept(z)}</span>
      </h2>
      <p className="muted">
        {ABOUT[z.zone]?.[1]} {z.count} {z.count === 1 ? "object" : "objects"}, {fmtBytes(z.bytes)}.{" "}
        <span className="mono small">{z.prefix}</span>
      </p>
      {z.zone === "quarantine" && (
        <p>
          <Link href="/rejected/" className="text-link">Read the rejected rows</Link>
        </p>
      )}
      {z.objects.length === 0 ? (
        <p className="muted">Empty.</p>
      ) : (
        <div className="scroll">
          <table className="data">
            <thead>
              <tr>
                <th scope="col">Object</th><th scope="col" className="num">Size</th><th scope="col">Modified</th>
                {!NO_DOWNLOAD.has(z.zone) && <th scope="col"><span className="sr-only">Download</span></th>}
              </tr>
            </thead>
            {[...groups].map(([g, objs]) => {
              const first = objs[0];
              return (
                <tbody key={g}>
                  <tr>
                    <th scope="rowgroup" colSpan={NO_DOWNLOAD.has(z.zone) ? 3 : 4} className="group">
                      {curated ? (
                        g ? <Link href={`/table/?name=${encodeURIComponent(g)}`}>{g}</Link> : "Other files"
                      ) : first.job ? (
                        <Link href={`/job/?id=${first.job}`}>{first.filename ?? first.job}</Link>
                      ) : (
                        "Other files"
                      )}
                    </th>
                  </tr>
                  {objs.map((o) => (
                    <tr key={o.key}>
                      <td className="mono clip" title={o.key}>
                        {curated && g ? o.path.split("/").slice(2).join("/") : o.path}
                      </td>
                      <td className="num">{fmtBytes(o.size)}</td>
                      <td>{fmtTime(o.modified)}</td>
                      {!NO_DOWNLOAD.has(z.zone) && (
                        <td>
                          <button
                            className="btn btn-line btn-small"
                            disabled={busy === o.key}
                            onClick={() => get(o.key)}
                            aria-label={`Download ${o.path}`}
                          >
                            {busy === o.key ? "Signing…" : "Download"}
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              );
            })}
          </table>
        </div>
      )}
      <ErrorBox error={error} />
    </section>
  );
}
