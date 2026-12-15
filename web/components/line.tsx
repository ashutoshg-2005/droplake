// The pipeline drawn as a transit line: eight stops, the job as the train.
// Shared by the landing replay and the live job page.

export const STOPS = [
  { name: "Parse", service: "Step Functions", what: "Reads who uploaded and which job from the file's S3 key." },
  { name: "Claim", service: "DynamoDB", what: "A conditional write, so a duplicate event can never run the same upload twice." },
  { name: "Standardize", service: "Lambda", what: "Finds the encoding and delimiter, cleans headers, sets aside rows with the wrong field count, infers every column's type." },
  { name: "Curate", service: "Athena + Iceberg", what: "Writes the file as a new version of its table and counts what changed since the last one. A cell that fails its type becomes NULL instead of failing the job." },
  { name: "Profile", service: "Athena", what: "One pass for nulls, failed casts, distinct values, min and max of every column, and a row count of the new version." },
  { name: "Report", service: "Lambda", what: "Writes the quality report and fails the run if any two row counts disagree." },
  { name: "MarkReady", service: "DynamoDB", what: "The table is ready to query." },
  { name: "Warehouse", service: "Glue → Aurora", what: "A Glue job copies this version into the Aurora PostgreSQL warehouse, in one transaction that rolls back unless every row arrived." },
] as const;

export type StopState = "done" | "here" | "failed" | "ahead";

export function Line({
  states,
  notes = [],
  train,
  label,
}: {
  states: StopState[];
  notes?: (string | undefined)[];
  train?: string;
  label: string;
}) {
  const here = states.findIndex((s) => s === "here" || s === "failed");
  const at = here === -1 ? (states.every((s) => s === "done") ? STOPS.length - 1 : 0) : here;
  return (
    <div className="line" style={{ "--at": at, "--stops": STOPS.length } as React.CSSProperties}>
      {train && here !== -1 && (
        <div className="train" aria-hidden="true">
          <span>{train}</span>
        </div>
      )}
      <ol aria-label={label}>
        {STOPS.map((s, i) => (
          <li key={s.name} className={`stop ${states[i]}`} aria-current={states[i] === "here" ? "step" : undefined}>
            <span className="dot" aria-hidden="true">
              {states[i] === "done" && <Icon name="check" />}
              {states[i] === "failed" && <Icon name="cross" />}
            </span>
            <span className="stop-name">{s.name}</span>
            <span className="stop-note">
              <span className="sr-only">{STATE_WORDS[states[i]]}. </span>
              {notes[i] ?? " "}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

const STATE_WORDS: Record<StopState, string> = { done: "Passed", here: "Now here", failed: "Stopped here", ahead: "Ahead" };

const PATHS = {
  check: "M4 10.5l4 4 8-9",
  cross: "M5 5l10 10M15 5L5 15",
  arrow: "M3 10h13M11 5l5 5-5 5",
  back: "M17 10H4M9 5l-5 5 5 5",
};

export function Icon({ name, size = 16 }: { name: keyof typeof PATHS; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.4"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d={PATHS[name]} />
    </svg>
  );
}
