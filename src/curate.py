"""Steps 3 and 4: write this upload as a new version (Iceberg snapshot) of its dataset, then profile that version.

Runs the Athena statements itself, polling every 0.25-2 s. Step Functions' Athena .sync integration polls about
once a minute, which was fine for one CTAS but not for the 3-5 statements a new version needs.
"""
import gzip
import json
import os
import time

import boto3
from botocore.config import Config

from csvcore import Meter, log, profile_sql, reconcile, version_sql

cfg = Config(retries={"mode": "standard"})  # standard mode retries Athena's TooManyRequestsException
athena = boto3.client("athena", config=cfg)
glue = boto3.client("glue", config=cfg)
s3 = boto3.client("s3", config=cfg)
meter = Meter(athena, glue, s3)
WORKGROUP = os.environ.get("WORKGROUP", "droplake-pipeline")


class AthenaQueryError(Exception):
    pass


def run(sql, db, athena_log, what):
    qid = athena.start_query_execution(QueryString=sql, WorkGroup=WORKGROUP,
                                       QueryExecutionContext={"Database": db})["QueryExecutionId"]
    wait = 0.25
    while True:
        ex = athena.get_query_execution(QueryExecutionId=qid)["QueryExecution"]
        if ex["Status"]["State"] in ("SUCCEEDED", "FAILED", "CANCELLED"):
            break
        time.sleep(wait)
        wait = min(wait * 1.5, 2)
    stats = ex.get("Statistics", {})
    athena_log.append({"what": what, "bytes": stats.get("DataScannedInBytes", 0), "ms": stats.get("TotalExecutionTimeInMillis"),
                       "type": ex.get("StatementType"), "qid": qid})  # DDL is not billed
    if ex["Status"]["State"] != "SUCCEEDED":
        raise AthenaQueryError(f"{what}: {ex['Status'].get('StateChangeReason', ex['Status']['State'])}"[:1000])
    return qid


def first_row(qid):
    rows = athena.get_query_results(QueryExecutionId=qid, MaxResults=2)["ResultSet"]["Rows"]
    header, values = ([c.get("VarCharValue") for c in r["Data"]] for r in rows[:2])
    return dict(zip(header, values))


def latest_version(db, table):
    """Newest append snapshot (CTAS or INSERT). The DELETE snapshot between two versions is not a version."""
    loc = glue.get_table(DatabaseName=db, Name=table)["Table"]["Parameters"]["metadata_location"]
    bucket, key = loc[len("s3://"):].split("/", 1)
    raw = s3.get_object(Bucket=bucket, Key=key)["Body"].read()
    meta = json.loads(gzip.decompress(raw) if key.endswith(".gz.metadata.json") else raw)
    appends = [s for s in meta.get("snapshots", []) if s.get("summary", {}).get("operation") == "append"]
    return str(max(appends, key=lambda s: s["timestamp-ms"])["snapshot-id"]) if appends else None


def handler(event, ctx):
    meter.start()
    std = event["std"]
    if event.get("step") == "profile":
        return profile(event, std, ctx)
    bucket, user, job = event["bucket"], event["user"], event["job"]
    db, ds, staging = std["db"], std["table"], std["staging_table"]
    try:
        cols = glue.get_table(DatabaseName=db, Name=ds)["Table"]["StorageDescriptor"]["Columns"]
        existing = {c["Name"]: c["Type"] for c in cols}
    except glue.exceptions.EntityNotFoundException:
        existing = {}
    columns, added, missing, widened = reconcile(existing, std["columns"])
    common = [c["name"] for c in columns if c["name"] in existing]
    stmts = version_sql(db, staging, ds, columns, added, common)
    athena_log, sql = [], []

    def go(what, text):
        sql.append(text)
        return run(text, db, athena_log, what)

    prev, diff = None, None
    if not existing:
        # a fresh location per attempt: a failed CTAS can leave files behind, and Iceberg wants an empty directory
        go("create", stmts["create"].replace(
            "__LOCATION__", f"s3://{bucket}/curated/{user}/datasets/{ds}/{job}-{event['attempt']}/"))
    else:
        # ponytail: DELETE + INSERT are two commits, so readers see an empty table for a few seconds, and two uploads of
        # one dataset at once can interleave. Report's row-count check fails the second run if they do; replay fixes it.
        prev = latest_version(db, ds)
        if added:
            go("add columns", stmts["add_columns"])
        go("clear", stmts["clear"])
        go("insert", stmts["insert"])
    snap = latest_version(db, ds)
    if prev and common:
        row = first_row(go("diff", stmts["diff"].replace("__NEW__", snap).replace("__OLD__", prev)))
        diff = {"rows_added": int(row["added"]), "rows_removed": int(row["removed"])}
    if existing:
        try:  # maintenance, not the job: expire snapshots past 30 days and delete their files
            go("vacuum", stmts["vacuum"])
        except AthenaQueryError as e:
            log(job, "vacuum.failed", error=str(e))
    log(job, "curate.done", table=f"{db}.{ds}", snapshot=snap, previous=prev, added=added, missing=missing, diff=diff)
    return {"snapshot": snap, "previous": prev, "columns": columns, "added": added, "missing": missing,
            "widened": widened, "diff": diff, "athena": athena_log, "sql": sql, "usage": meter.usage("curate", ctx)}


def profile(event, std, ctx):
    cur, athena_log = event["cur"], []
    text = profile_sql(std["db"], std["staging_table"], std["table"], cur["columns"]).replace("__SNAPSHOT__", cur["snapshot"])
    stats = first_row(run(text, std["db"], athena_log, "profile"))
    return {"stats": stats, "athena": athena_log, "usage": meter.usage("profile", ctx)}
