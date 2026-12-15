"""Pure CSV logic: encoding, delimiter, headers, type inference, the SQL the pipeline runs, and job pricing.

No AWS calls here, so everything is unit-testable (tests/test_csvcore.py).
"""
import collections
import csv
import json
import re
import time
from datetime import datetime

MAX_COLUMNS = 100  # ponytail: keeps generated SQL under Step Functions' 256 KB payload; stash SQL in S3 to lift it
SAMPLE_ROWS = 10_000
CONFORM_RATIO = 0.95  # a column gets a type if >=95% of its non-null sample values fit it
NULL_TOKENS = ("", "na", "n/a", "null", "none", "nan", "-")
TRUE_WORDS = ("true", "yes", "y", "t")
FALSE_WORDS = ("false", "no", "n", "f")
FIELD_DELIM = "\x01"  # canonical staged format: Hive ^A-delimited, so quotes/commas in values never matter

# (python strptime format, Athena/Trino date_parse format). Day-first before month-first: ambiguous → day-first.
DATE_FORMATS = [
    ("%Y-%m-%d", "%Y-%m-%d"),
    ("%d/%m/%Y", "%d/%m/%Y"),
    ("%m/%d/%Y", "%m/%d/%Y"),
    ("%d-%m-%Y", "%d-%m-%Y"),
    ("%Y/%m/%d", "%Y/%m/%d"),
    ("%d.%m.%Y", "%d.%m.%Y"),
    ("%d %b %Y", "%d %b %Y"),
]
TS_FORMATS = [
    ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%i:%s"),
    ("%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%i:%s"),
    ("%Y-%m-%d %H:%M", "%Y-%m-%d %H:%i"),
    ("%d/%m/%Y %H:%M", "%d/%m/%Y %H:%i"),
    ("%m/%d/%Y %H:%M", "%m/%d/%Y %H:%i"),
]
INT_RE = re.compile(r"^[+-]?\d+$")
FLOAT_RE = re.compile(r"^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$")
THOUSANDS_RE = r"^[+-]?\d{1,3}(,\d{3})+(\.\d+)?$"  # shared by Python and SQL so both agree
IDENT_RE = re.compile(r"^[a-z_][a-z0-9_]*$")


class BadFileError(Exception):
    """The upload can't be processed (binary, empty, too wide). Not retried by Step Functions."""


def log(job, msg, **fields):
    """One JSON line per event; CloudWatch Logs Insights filters on jobId."""
    print(json.dumps({"jobId": job, "msg": msg, **fields}, default=str))


# ---------- file shape ----------

def detect_encoding(head: bytes) -> str:
    if not head.strip():
        raise BadFileError("File is empty.")
    if b"\x00" in head:
        raise BadFileError("File looks binary, not text CSV.")
    if head.startswith(b"\xef\xbb\xbf"):
        return "utf-8-sig"
    try:
        head.decode("utf-8")
        return "utf-8"
    except UnicodeDecodeError as e:
        if e.start >= len(head) - 3:  # the 64 KB sample cut a multi-byte char in half
            return "utf-8"
    try:
        head.decode("cp1252")
        return "cp1252"
    except UnicodeDecodeError:
        return "latin-1"  # decodes anything


def sniff_delimiter(text: str) -> str:
    try:
        return csv.Sniffer().sniff(text[:50_000], delimiters=",;|\t").delimiter
    except csv.Error:
        return ","  # single column, or too irregular to tell


def clean_identifier(raw: str, fallback: str) -> str:
    name = re.sub(r"[^a-z0-9]+", "_", raw.strip().lower()).strip("_")[:60] or fallback
    return "c_" + name if name[0].isdigit() else name


def clean_headers(raw: list) -> list:
    if len(raw) > MAX_COLUMNS:
        raise BadFileError(f"{len(raw)} columns; the limit is {MAX_COLUMNS}.")
    out, seen = [], set()
    for i, h in enumerate(raw, 1):
        base = name = clean_identifier(h, f"col_{i}")
        k = 2
        while name in seen:
            name, k = f"{base}_{k}", k + 1
        seen.add(name)
        out.append(name)
    return out


def clean_value(v: str) -> str:
    return v.replace(FIELD_DELIM, " ").replace("\r", " ").replace("\n", " ")


def db_name(user: str) -> str:
    return "dl_" + re.sub(r"[^a-z0-9]", "", user.lower())[:40]


def dataset_name(filename: str) -> str:
    """Uploads with the same file name are versions of one dataset (one Iceberg table)."""
    name = clean_identifier(filename.rsplit(".", 1)[0], "dataset")[:60]
    return "d_" + name if name.startswith("stg_") else name  # stg_ is reserved for staging tables


# ---------- type inference ----------

def is_null(v: str) -> bool:
    return v.strip().lower() in NULL_TOKENS


def _num(v: str) -> str:
    return v.replace(",", "") if re.match(THOUSANDS_RE, v) else v


def _fits(v: str, kind: str, fmt=None) -> bool:
    if kind == "boolean":
        return v.lower() in TRUE_WORDS + FALSE_WORDS
    if kind == "bigint":
        n = _num(v)
        return bool(INT_RE.match(n)) and -(2**63) <= int(n) < 2**63
    if kind == "double":
        return bool(FLOAT_RE.match(_num(v)))
    try:
        datetime.strptime(v, fmt)
        return True
    except ValueError:
        return False


def _ratio(values, kind, fmt=None):
    return sum(_fits(v, kind, fmt) for v in values) / len(values)


def infer_type(sample: list) -> dict:
    """Pick the narrowest type that >=95% of non-null values fit. Misfits become NULL + counted as bad cells."""
    values = [v.strip() for v in sample if not is_null(v)]
    if not values:
        return {"type": "string"}
    if any(re.match(r"^0\d+$", v) for v in values):
        return {"type": "string"}  # leading zeros (IDs, PIN codes, phones) must survive
    for kind in ("boolean", "bigint", "double"):
        if _ratio(values, kind) >= CONFORM_RATIO:
            return {"type": kind}
    for kind, formats in (("timestamp", TS_FORMATS), ("date", DATE_FORMATS)):
        fits = [(py, sql) for py, sql in formats if _ratio(values, kind, py) >= CONFORM_RATIO]
        if fits:
            ambiguous = {"%d/%m/%Y", "%m/%d/%Y"} <= {py for py, _ in fits} or \
                        {"%d/%m/%Y %H:%M", "%m/%d/%Y %H:%M"} <= {py for py, _ in fits}
            return {"type": kind, "format": fits[0][1], "ambiguous": ambiguous}
    return {"type": "string"}


# ---------- SQL (identifiers are validated + quoted; values never interpolated) ----------

def q(name: str) -> str:
    if not IDENT_RE.match(name):
        raise ValueError(f"unsafe identifier {name!r}")
    return f'"{name}"'


def _lit(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


def raw_expr(col: str) -> str:
    tokens = ", ".join(_lit(t) for t in NULL_TOKENS)
    return f"CASE WHEN lower(trim({q(col)})) IN ({tokens}) THEN NULL ELSE trim({q(col)}) END"


def typed_expr(col: str, info: dict) -> str:
    c, kind = q(col), info["type"]
    num = f"CASE WHEN regexp_like({c}, {_lit(THOUSANDS_RE)}) THEN replace({c}, ',', '') ELSE {c} END"
    if kind == "bigint":
        return f"TRY_CAST({num} AS BIGINT)"
    if kind == "double":
        return f"TRY_CAST({num} AS DOUBLE)"
    if kind == "boolean":
        t = ", ".join(_lit(w) for w in TRUE_WORDS)
        f = ", ".join(_lit(w) for w in FALSE_WORDS)
        return f"CASE WHEN lower({c}) IN ({t}) THEN true WHEN lower({c}) IN ({f}) THEN false END"
    if kind == "date":
        return f"TRY(CAST(date_parse({c}, {_lit(info['format'])}) AS DATE))"
    if kind == "timestamp":
        return f"CAST(TRY(date_parse({c}, {_lit(info['format'])})) AS timestamp(6))"  # Iceberg stores microseconds
    return c


# ---------- versions: one Iceberg table per dataset, a new snapshot per upload ----------

WIDENS = {("bigint", "double")}  # (new data, existing column): new values fit the existing type


def reconcile(existing: dict, columns: list) -> tuple:
    """Fit this upload's inferred types to the table's. Types may stay or widen, never narrow.

    existing: {name: type} of the current table ({} for a new dataset).
    Returns (columns with final types, added names, missing names, widened names).
    """
    out, added, widened, conflicts = [], [], [], []
    for c in columns:
        old = existing.get(c["name"])
        if old is None:
            added.append(c["name"])
            out.append(c)
        elif old == c["type"]:
            out.append(c)
        elif old == "string" or (c["type"], old) in WIDENS:
            widened.append(c["name"])
            out.append({k: v for k, v in c.items() if k not in ("format", "ambiguous")} | {"type": old})
        else:
            conflicts.append(f"{c['name']} was {old}, this file has {c['type']}")
    if conflicts:
        raise BadFileError("Column types changed since the last upload of this dataset: " + "; ".join(conflicts)
                           + ". Rename the file to start a new dataset.")
    names = {c["name"] for c in columns}
    return out, (added if existing else []), [n for n in existing if n not in names], widened




def _select(db: str, staging: str, columns: list) -> str:
    inner = ", ".join(f"{raw_expr(c['name'])} AS {q(c['name'])}" for c in columns)
    outer = ", ".join(f"{typed_expr(c['name'], c)} AS {q(c['name'])}" for c in columns)
    return f"SELECT {outer} FROM (SELECT {inner} FROM {q(db)}.{q(staging)}) r"


def version_sql(db: str, staging: str, dataset: str, columns: list, added: list, common: list) -> dict:
    """The statements one upload may run. The curate Lambda fills in __LOCATION__ and the __NEW__/__OLD__ snapshot ids.

    First upload: create (CTAS, snapshot 1). Later uploads: add_columns?, clear, insert (a new snapshot), diff, vacuum.
    """
    t, ddl = f"{q(db)}.{q(dataset)}", f"`{db}`.`{dataset}`"  # ALTER TABLE is Hive DDL: backticks; names validated by q()
    types = {c["name"]: c["type"] for c in columns}
    shared = ", ".join(q(n) for n in common)
    side = lambda a, b: (f"(SELECT count(*) FROM (SELECT {shared} FROM {t} FOR VERSION AS OF {a} "
                         f"EXCEPT SELECT {shared} FROM {t} FOR VERSION AS OF {b}))")
    return {
        "create": f"CREATE TABLE {t} WITH (table_type = 'ICEBERG', is_external = false, format = 'PARQUET', "
                  f"write_compression = 'SNAPPY', location = '__LOCATION__', vacuum_max_snapshot_age_seconds = 2592000) "
                  f"AS {_select(db, staging, columns)}",
        "add_columns": f"ALTER TABLE {ddl} ADD COLUMNS ({', '.join(f'`{q(n)[1:-1]}` {types[n]}' for n in added)})",
        "clear": f"DELETE FROM {t}",
        "insert": f"INSERT INTO {t} ({', '.join(q(c['name']) for c in columns)}) {_select(db, staging, columns)}",
        "diff": f"SELECT {side('__NEW__', '__OLD__')} AS \"added\", {side('__OLD__', '__NEW__')} AS \"removed\"",
        "vacuum": f"VACUUM {db}.{dataset}",  # ponytail: unquoted as in the docs; a dataset named like a SQL keyword fails here
    }


def profile_sql(db: str, staging: str, dataset: str, columns: list) -> str:
    """One pass over the staged file: per column nulls, cast failures, distinct estimate, min, max.
    Plus the row count of the new version, read back from Iceberg (__SNAPSHOT__)."""
    inner = ", ".join(f"{raw_expr(c['name'])} AS {q(c['name'])}" for c in columns)
    parts = ["count(*) AS \"rows\"",
             f"(SELECT count(*) FROM {q(db)}.{q(dataset)} FOR VERSION AS OF __SNAPSHOT__) AS \"curated_rows\""]
    for i, c in enumerate(columns):
        n, t = q(c["name"]), typed_expr(c["name"], c)
        parts += [
            f"count_if({n} IS NULL) AS \"n{i}\"",
            f"count_if({n} IS NOT NULL AND ({t}) IS NULL) AS \"b{i}\"",
            f"approx_distinct({n}) AS \"d{i}\"",
            f"substr(CAST(min({t}) AS VARCHAR), 1, 40) AS \"lo{i}\"",
            f"substr(CAST(max({t}) AS VARCHAR), 1, 40) AS \"hi{i}\"",
        ]
    return f"SELECT {', '.join(parts)} FROM (SELECT {inner} FROM {q(db)}.{q(staging)}) r"


def athena_cost_usd(scanned_bytes: list) -> float:
    """$5/TB, each query billed at least 10 MB."""
    return round(sum(max(b, 10 * 2**20) for b in scanned_bytes) / 1e12 * 5, 6)


def build_report(std: dict, cur: dict, stats: dict) -> dict:
    """Merge Standardize's counts with Athena's profile row; reconcile both sides. cur is the curate step's output."""
    rows, curated = int(stats["rows"]), int(stats["curated_rows"])
    columns, bad_cells = [], 0
    for i, c in enumerate(cur["columns"]):
        nulls, bad = int(stats[f"n{i}"]), int(stats[f"b{i}"])
        bad_cells += bad
        columns.append({**c, "nulls": nulls, "bad": bad, "distinct": int(stats[f"d{i}"]),
                        "min": stats.get(f"lo{i}"), "max": stats.get(f"hi{i}"),
                        "null_pct": round(100 * nulls / rows, 1) if rows else 0.0,
                        "bad_pct": round(100 * bad / rows, 1) if rows else 0.0})
    checks = {
        "athena_sees_every_staged_row": rows == std["rows_good"],
        "new_version_has_every_row": curated == std["rows_good"],
        "every_input_row_accounted_for": std["rows_good"] + std["rows_quarantined"] == std["rows_total"],
    }
    total, ncols = std["rows_total"], max(len(columns), 1)
    score = 100 * (1 - (std["rows_quarantined"] + bad_cells / ncols) / total) if total else 0
    scanned = [q["bytes"] for q in cur["athena"] if q.get("type") != "DDL"]
    return {
        "db": std["db"], "table": std["table"], "encoding": std["encoding"], "delimiter": std["delimiter"],
        "rows_total": total, "rows_curated": curated, "rows_quarantined": std["rows_quarantined"],
        "blank_lines": std["blank_lines"], "bad_cells": bad_cells, "columns": columns,
        "quarantine_sample": std["quarantine_sample"], "checks": checks, "reconciled": all(checks.values()),
        "quality_score": round(max(score, 0), 1), "scanned_bytes": sum(scanned),
        "athena_cost_usd": athena_cost_usd(scanned), "sql": cur["sql"],
        "version": {k: cur[k] for k in ("snapshot", "previous", "added", "missing", "widened", "diff")},
    }


# ---------- the cost ticket: measured usage x list price ----------

# ponytail: eu-north-1 list prices from the AWS Price List API on 2026-12-15; re-read them if AWS reprices.
PRICES = {"sfn_transition": 0.000025, "lambda_gb_s": 0.0000133334, "lambda_request": 0.0000002,
          "athena_tb": 5.0, "s3_tier1": 0.000005, "s3_tier2": 0.0000004, "glue_request": 0.000001,
          "glue_dpu_hour": 0.44, "aurora_acu_hour": 0.14}
S3_TIER1 = {"PutObject", "CopyObject", "ListObjects", "ListObjectsV2", "CreateMultipartUpload", "UploadPart",
            "CompleteMultipartUpload"}
S3_FREE = {"DeleteObject", "DeleteObjects", "AbortMultipartUpload"}
PIPELINE_STATES = 9  # Parse, Claim, Standardize, Curate, Profile, Report, MarkReady, Warehouse, MarkLoaded
AURORA_AWAKE_S = 300  # seconds_until_auto_pause in warehouse.tf


class Meter:
    """Measures one Lambda invocation for the ticket: elapsed time, memory, and every AWS API call it made."""

    def __init__(self, *clients):
        self.calls, self.t0 = collections.Counter(), time.monotonic()
        for c in clients:
            c.meta.events.register("after-call", self._count)

    def _count(self, event_name, **_):
        self.calls[event_name.split(".", 1)[1]] += 1  # after-call.s3.PutObject -> s3.PutObject

    def start(self):
        self.calls.clear()  # warm containers reuse the module
        self.t0 = time.monotonic()

    def usage(self, fn, ctx):
        return {"fn": fn, "ms": max(1, round((time.monotonic() - self.t0) * 1000)),
                "mb": int(getattr(ctx, "memory_limit_in_mb", 128)), "calls": dict(self.calls)}


def ticket(usage: dict, transitions: int = PIPELINE_STATES, warehouse: dict | None = None) -> dict:
    """Itemised cost of one run at list price, before the free tier. usage = {"lambdas": [...], "athena": [...]};
    warehouse = the job's Glue load ({"seconds", "dpu"}) once it has run."""
    p, lines = PRICES, []

    def line(item, detail, usd):
        lines.append({"item": item, "detail": detail, "usd": usd})

    line("Step Functions", f"{transitions} state transitions", transitions * p["sfn_transition"])
    calls = collections.Counter()
    for u in usage["lambdas"]:
        calls.update(u["calls"])
        gb_s = u["ms"] / 1000 * u["mb"] / 1024
        line(f"Lambda {u['fn']}", f"{u['ms']:,} ms at {u['mb']} MB", gb_s * p["lambda_gb_s"] + p["lambda_request"])
    for a in usage["athena"]:
        if a.get("type") == "DDL":
            line(f"Athena {a['what']}", "DDL statement, not billed", 0.0)
            continue
        billed = max(a["bytes"], 10 * 2**20)
        line(f"Athena {a['what']}", f"{a['bytes']:,} bytes scanned, billed as {billed / 2**20:.0f} MB",
             billed / 1e12 * p["athena_tb"])
    s3 = {k.split(".", 1)[1]: v for k, v in calls.items() if k.startswith("s3.")}
    tier1 = sum(v for k, v in s3.items() if k in S3_TIER1)
    tier2 = sum(v for k, v in s3.items() if k not in S3_TIER1 | S3_FREE)
    line("S3 requests", f"{tier1} PUT/LIST, {tier2} GET/HEAD by the Lambdas",
         tier1 * p["s3_tier1"] + tier2 * p["s3_tier2"])
    glue = sum(v for k, v in calls.items() if k.startswith("glue."))
    line("Glue Data Catalog", f"{glue} requests by the Lambdas", glue * p["glue_request"])
    if warehouse and warehouse.get("seconds") is not None:
        s, dpu = int(warehouse["seconds"]), float(warehouse.get("dpu") or 0.0625)
        billed = max(s, 60)  # Python shell jobs bill per second, 1-minute minimum
        line("Glue warehouse load", f"{s} s at {dpu:g} DPU, billed as {billed} s", billed / 3600 * dpu * p["glue_dpu_hour"])
        # ponytail: an upper bound. Loads close together share one awake period; the Cost page has the real bill.
        line("Aurora Serverless v2", f"up to {AURORA_AWAKE_S // 60} min awake at 0.5 ACU, then it pauses",
             AURORA_AWAKE_S / 3600 * 0.5 * p["aurora_acu_hour"])
    return {"lines": lines, "totalUsd": sum(l["usd"] for l in lines),
            "basis": "List prices in eu-north-1, before the free tier. Athena's own reads of S3 are not itemised."}
