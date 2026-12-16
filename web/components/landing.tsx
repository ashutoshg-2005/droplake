"use client";
import { useEffect, useState } from "react";
import { signIn } from "@/lib/client";
import { Icon, Line, STOPS, type StopState } from "@/components/line";

// A real run from the deployed stack's smoke test (Step Functions history, messy_students.csv).
const RUN = {
  file: "messy_students.csv",
  table: "messy_students",
  seconds: [0, 0.09, 0.64, 2.73, 2.46, 0.64, 0.12, 19] as (number | undefined)[], // one per stop; a missing one shows no note
  rowsIn: 24,
  curated: 22,
  quarantined: 2,
  quality: 90.7,
};

const PROOF = [
  ["Messy file reaches READY", "24 rows in, 22 curated, 2 quarantined"],
  ["Row counts reconcile", "Lambda, Athena and the new version all count 22"],
  ["Clean file, every row kept", "20 of 20 rows"],
  ["Binary file renamed .csv", "Fails with BadFileError, readable in the UI"],
  ["Same file name, edited", "Version 2 of the same table: 1 row added, 2 removed, 1 new column"],
  ["Time travel", "Version 1 still has 20 rows; version 2 has 19"],
  ["Owner queries own table", "count(*) = 22"],
  ["Another user queries it", "Denied by IAM: Insufficient permissions"],
  ["Every run prints a fare", "13 itemised lines, measured from the run"],
  ["Health, loads and costs", "Each user sees only their own"],
  ["Last version deleted", "Table and its files are gone"],
];

// The fare of the replayed run above, from its own ticket (list prices, eu-north-1, before the free tier).
const FARES = [
  ["Step Functions", "7 state transitions", "$0.000175"],
  ["Lambda, 4 invocations", "6,037 ms in total, 256 to 1024 MB", "$0.000026"],
  ["Athena, 2 queries", "1.2 KB scanned each, billed at the 10 MB minimum", "$0.000105"],
  ["S3 and Glue Data Catalog", "7 S3 requests, 6 catalog requests", "$0.000023"],
];

function useReplay() {
  const [at, setAt] = useState(-1); // -1 before departure, STOPS.length after arrival
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setAt(STOPS.length);
      return;
    }
    let i = 0;
    let t: ReturnType<typeof setTimeout>;
    const step = () => {
      setAt(i);
      if (i < STOPS.length) t = setTimeout(step, 380 + (RUN.seconds[i++] ?? 0) * 40); // long stops stay long, just faster
    };
    t = setTimeout(step, 500);
    return () => clearTimeout(t);
  }, []);
  return at;
}

export function Landing() {
  const at = useReplay();
  const states: StopState[] = STOPS.map((_, i) => (i < at ? "done" : i === at ? "here" : "ahead"));
  const notes = STOPS.map((_, i) => (i < at && RUN.seconds[i] != null ? `${RUN.seconds[i]} s` : undefined));
  const arrived = at >= STOPS.length;

  return (
    <div className="landing">
      <section className="hero" aria-labelledby="hero-title">
        <div className="wrap">
          <div className="hero-copy">
            <h1 id="hero-title">CSV in. Queryable table out.</h1>
            <p className="lead">
              Drop a spreadsheet in the browser. A serverless pipeline on AWS cleans it, types every column, sets
              aside the rows it can't trust and hands you a versioned table to query with SQL. You watch every stop.
            </p>
            <div className="hero-actions">
              <button className="btn btn-black" onClick={() => signIn("/", "sign-up")}>
                Upload a CSV <Icon name="arrow" />
              </button>
              <a className="text-link" href="#stops">
                How it works
              </a>
            </div>
          </div>
          <div className="replay-line">
            <Line states={states} notes={notes} train={RUN.file} label={`Pipeline replay for ${RUN.file}`} />
          </div>
          <div className={`arrival ${arrived ? "in" : ""}`} aria-live="polite">
              {arrived ? (
                <>
                  <p className="arrival-title">
                    <Icon name="check" /> {RUN.table} is ready
                  </p>
                  <p className="sum" aria-label={`${RUN.rowsIn} rows in equals ${RUN.curated} curated plus ${RUN.quarantined} quarantined`}>
                    <span><b>{RUN.rowsIn}</b> rows in</span>
                    <span className="op">=</span>
                    <span><b>{RUN.curated}</b> curated</span>
                    <span className="op">+</span>
                    <span><b>{RUN.quarantined}</b> quarantined</span>
                  </p>
                  <p className="arrival-meta">Quality {RUN.quality}% · every count reconciled</p>
                </>
              ) : (
                <p className="arrival-meta">
                  {at < 0 ? "Departing" : `Next stop: ${STOPS[Math.min(at + 1, STOPS.length - 1)].name}`}
                </p>
              )}
          </div>
          <p className="replay-note">A real run from this deployment, replayed faster. Times under each stop are the real ones.</p>
        </div>
      </section>

      <section id="stops" className="screen stops" aria-labelledby="stops-title">
        <div className="wrap split">
          <div>
            <h2 id="stops-title">Seven stops, no servers</h2>
            <p className="lead-dark">
              S3 announces the upload to EventBridge, which starts one Step Functions run. Athena does the heavy
              lifting; three small Lambdas, each with its own least-privilege role, do the rest.
            </p>
          </div>
          <ol className="stop-list">
            {STOPS.map((s) => (
              <li key={s.name}>
                <span className="dot" aria-hidden="true" />
                <div>
                  <p className="stop-head">
                    {s.name} <span className="plate">{s.service}</span>
                  </p>
                  <p>{s.what}</p>
                </div>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section className="screen board-screen" aria-labelledby="proof-title">
        <div className="wrap">
          <h2 id="proof-title">It checks itself</h2>
          <p className="lead-dark">
            After every deploy, a smoke test runs two fake users through the live stack. This is its last result.
          </p>
          <table className="board">
            <thead>
              <tr>
                <th scope="col">Check</th>
                <th scope="col">Result</th>
                <th scope="col" className="board-status">Status</th>
              </tr>
            </thead>
            <tbody>
              {PROOF.map(([check, result]) => (
                <tr key={check}>
                  <td>{check}</td>
                  <td>{result}</td>
                  <td className="board-status">
                    <span className="pass">
                      <Icon name="check" size={14} /> Pass
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="screen" aria-labelledby="rules-title">
        <div className="wrap split">
          <h2 id="rules-title">Rules the line runs on</h2>
          <dl className="rules">
            <dt>Every upload is a version</dt>
            <dd>
              Upload a file with the same name and it becomes the next snapshot of the same Apache Iceberg table. The job
              page shows what changed, and any version from the last 30 days can still be queried.
            </dd>
            <dt>Your data, enforced by IAM</dt>
            <dd>
              Every query runs with temporary credentials scoped to one person's tables. Ask for someone else's and
              AWS refuses, whatever the SQL says.
            </dd>
            <dt>Failures pick up where they stopped</dt>
            <dd>
              A failed run can be redriven from the failed stop; earlier work is kept. Any job can be replayed from the
              original upload, and undelivered events wait in a dead-letter queue.
            </dd>
            <dt>Bad rows are explained, not hidden</dt>
            <dd>
              Rows with the wrong number of fields go to quarantine with the line number and the reason. Cells that
              fail their type are counted per column.
            </dd>
            <dt>Generated SQL can't be injected</dt>
            <dd>Column names are cleaned to safe identifiers and quoted. Values never go into SQL.</dd>
          </dl>
        </div>
      </section>

      <section className="screen" aria-labelledby="fares-title">
        <div className="wrap">
          <h2 id="fares-title">Fares</h2>
          <p className="lead-dark">
            What the run replayed above cost, measured from the run itself and priced at list rates before the free tier.
            Every job prints its own ticket like this one.
          </p>
          <table className="fares">
            <thead>
              <tr>
                <th scope="col">Service</th>
                <th scope="col">Measured</th>
                <th scope="col" className="num">Cost</th>
              </tr>
            </thead>
            <tbody>
              {FARES.map(([svc, use, cost]) => (
                <tr key={svc}>
                  <td>{svc}</td>
                  <td>{use}</td>
                  <td className="num">{cost}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td>One run</td>
                <td>About 30 runs like this per US cent</td>
                <td className="num">$0.000329</td>
              </tr>
            </tfoot>
          </table>
          <p className="fares-note">
            DynamoDB, Cognito, CloudFront, EventBridge and SQS add nothing at this scale. Each user query is capped at
            100 MB scanned.
          </p>
        </div>
      </section>

      <section className="close" aria-labelledby="close-title">
        <div className="wrap close-row">
          <h2 id="close-title">Put your own file on the line.</h2>
          <button className="btn btn-yellow" onClick={() => signIn("/")}>
            Sign in and upload <Icon name="arrow" />
          </button>
        </div>
        <p className="wrap foot">Serverless on AWS in eu-north-1 · Terraform · Next.js on CloudFront</p>
      </section>
    </div>
  );
}
