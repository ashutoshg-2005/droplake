"""Glue Python shell job: copy one version of a curated Iceberg table into Aurora PostgreSQL, the warehouse.

Step Functions starts it once a job is READY. It reads that exact snapshot through Athena, then streams Athena's CSV
result into Postgres with COPY, inside one transaction that drops and recreates the table (Postgres DDL is
transactional). Readers see the old version or the new one, never an empty or half-loaded table, and the row count
must match the pipeline's or nothing is committed.

Auth is a 15-minute IAM token signed with the job's role: the express cluster has no password at all.
Athena's CSV quotes every value and leaves NULL unquoted and empty, which is exactly how COPY ... CSV reads NULL.
"""
import io
import json
import re
import ssl
import sys
import time

import boto3
import pg8000.native

NAME = re.compile(r"^[a-z_][a-z0-9_]{0,62}$")
PG_TYPES = {"string": "text", "bigint": "bigint", "double": "double precision", "boolean": "boolean",
            "date": "date", "timestamp": "timestamp"}


def args(argv):
    out, it = {}, iter(argv[1:])
    for a in it:
        if a.startswith("--"):
            out[a[2:]] = next(it, "")
    return out


def q(name):
    if not NAME.match(name):  # names come from csvcore.clean_identifier; refuse anything else outright
        raise ValueError(f"unsafe identifier {name!r}")
    return f'"{name}"'


def load_sql(schema, table, columns):
    """columns: [(name, glue_type)] -> (statements before the rows, COPY statement, count query)."""
    cols = ", ".join(f"{q(n)} {PG_TYPES.get(t, 'text')}" for n, t in columns)
    target = f"{q(schema)}.{q(table)}"
    return ([f"CREATE SCHEMA IF NOT EXISTS {q(schema)}", f"DROP TABLE IF EXISTS {target}", f"CREATE TABLE {target} ({cols})"],
            f"COPY {target} FROM STDIN WITH (FORMAT csv, HEADER true)",
            f"SELECT count(*) FROM {target}")


def connect(host, user, timeout=30):
    """Express clusters scale to zero: the first connection wakes it, so retry for up to ~2 minutes."""
    rds = boto3.client("rds")
    for attempt in range(8):
        try:
            token = rds.generate_db_auth_token(DBHostname=host, Port=5432, DBUsername=user)
            return pg8000.native.Connection(user, host=host, port=5432, database="postgres", password=token,
                                            ssl_context=ssl.create_default_context(), timeout=timeout)
        except Exception as e:  # noqa: BLE001 - resume shows up as timeouts or "starting up" errors
            if attempt == 7:
                raise
            print(json.dumps({"event": "warehouse.connect_retry", "error": repr(e)[:300]}))
            time.sleep(15)


def athena_csv(athena, s3, sql, db, workgroup, output):
    qid = athena.start_query_execution(QueryString=sql, WorkGroup=workgroup, QueryExecutionContext={"Database": db},
                                       ResultConfiguration={"OutputLocation": output})["QueryExecutionId"]
    wait = 0.5
    while True:
        ex = athena.get_query_execution(QueryExecutionId=qid)["QueryExecution"]
        if ex["Status"]["State"] in ("SUCCEEDED", "FAILED", "CANCELLED"):
            break
        time.sleep(wait)
        wait = min(wait * 1.5, 3)
    if ex["Status"]["State"] != "SUCCEEDED":
        raise RuntimeError(f"athena: {ex['Status'].get('StateChangeReason', ex['Status']['State'])}")
    bucket, key = ex["ResultConfiguration"]["OutputLocation"][len("s3://"):].split("/", 1)
    return io.BytesIO(s3.get_object(Bucket=bucket, Key=key)["Body"].read())  # COPY wants readinto(); uploads cap at 100 MB


def main():
    a = args(sys.argv)
    if not re.fullmatch(r"[0-9a-f]{32}", a["job"]):  # it goes into the table comment below
        raise ValueError("bad job id")
    glue = boto3.client("glue")
    columns = [(c["Name"], c["Type"]) for c in
               glue.get_table(DatabaseName=a["db"], Name=a["table"])["Table"]["StorageDescriptor"]["Columns"]]
    before, copy, count = load_sql(a["db"], a["table"], columns)
    select = f"SELECT * FROM {q(a['db'])}.{q(a['table'])} FOR VERSION AS OF {int(a['snapshot'])}"
    body = athena_csv(boto3.client("athena"), boto3.client("s3"), select, a["db"], a["workgroup"],
                      f"s3://{a['bucket']}/athena-results/pipeline/warehouse/")

    conn = connect(a["host"], a["db_user"])
    try:
        conn.run("BEGIN")
        for s in before:
            conn.run(s)
        meta = json.dumps({"job": a["job"], "snapshot": a["snapshot"], "loadedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ")})
        conn.run(f"COMMENT ON TABLE {q(a['db'])}.{q(a['table'])} IS '{meta}'")  # only hex, digits and a date
        conn.run(copy, stream=body)
        n = conn.run(count)[0][0]
        if n != int(a["rows"]):
            raise RuntimeError(f"warehouse would have {n} rows, the curated version has {a['rows']}: not committed")
        conn.run("COMMIT")
    except Exception:
        try:
            conn.run("ROLLBACK")
        except Exception:  # noqa: BLE001 - a dead connection rolls back on its own; keep the real error
            pass
        raise
    finally:
        conn.close()
    print(json.dumps({"event": "warehouse.loaded", "job": a["job"], "table": f"{a['db']}.{a['table']}", "rows": n}))


if __name__ == "__main__":
    main()
