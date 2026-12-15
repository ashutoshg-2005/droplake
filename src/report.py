"""Step 5: write quality.json, fail the run if the counts don't reconcile, clean up staging, total the usage."""
import json

import boto3

from csvcore import Meter, build_report, log

s3 = boto3.client("s3")
glue = boto3.client("glue")
meter = Meter(s3, glue)


class ReconciliationError(Exception):
    pass


def handler(event, ctx):
    meter.start()
    bucket, user, job, std, cur, prof = (event[k] for k in ("bucket", "user", "job", "std", "cur", "prof"))
    athena = cur["athena"] + prof["athena"]
    report = build_report(std, {**cur, "athena": athena}, prof["stats"])
    s3.put_object(Bucket=bucket, Key=f"reports/{user}/{job}/quality.json",
                  Body=json.dumps(report).encode(), ContentType="application/json")
    log(job, "report", reconciled=report["reconciled"], score=report["quality_score"], checks=report["checks"])
    if not report["reconciled"]:
        raise ReconciliationError(json.dumps(report["checks"]))  # staging kept for debugging; redrive after a fix

    try:
        glue.delete_table(DatabaseName=std["db"], Name=std["staging_table"])
    except glue.exceptions.EntityNotFoundException:
        pass
    s3.delete_object(Bucket=bucket, Key=f"staged/{user}/{job}/data.txt")
    usage = {"lambdas": [std["usage"], cur["usage"], prof["usage"], meter.usage("report", ctx)], "athena": athena}
    return {k: report[k] for k in ("rows_total", "rows_curated", "rows_quarantined", "quality_score", "scanned_bytes")} \
        | {"columns": len(report["columns"]), "snapshot": cur["snapshot"], "usage": json.dumps(usage, separators=(",", ":"))}
