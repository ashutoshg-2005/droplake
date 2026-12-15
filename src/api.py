"""HTTP API for the ops portal. One function, routed by API Gateway's routeKey.

Identity always comes from the verified JWT (sub), never from the request body or path.
"""
import collections
import csv
import datetime
import decimal
import gzip
import io
import json
import math
import os
import re
import ssl
import time
import uuid

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

from csvcore import PIPELINE_STATES, athena_cost_usd, dataset_name, db_name, ticket

REGION = os.environ.get("AWS_REGION", "eu-north-1")
BUCKET = os.environ.get("BUCKET", "")
SM_ARN = os.environ.get("STATE_MACHINE_ARN", "")
MAX_UPLOAD = 100 * 1024 * 1024
UPLOADS_PER_DAY = 25  # per user: open sign-up must not be able to spend the account's credits
JOB_RE = re.compile(r"^[0-9a-f]{32}$")
QID_RE = re.compile(r"^[0-9a-f-]{36}$")
NAME_RE = re.compile(r"^[a-z_][a-z0-9_]{0,127}$")  # what csvcore.clean_identifier can produce

s3 = boto3.client("s3", region_name=REGION, endpoint_url=f"https://s3.{REGION}.amazonaws.com",
                  config=Config(signature_version="s3v4", s3={"addressing_style": "virtual"}))
jobs = boto3.resource("dynamodb", region_name=REGION).Table(os.environ.get("TABLE", "droplake-jobs"))
sfn = boto3.client("stepfunctions", region_name=REGION)
glue = boto3.client("glue", region_name=REGION)
logs = boto3.client("logs", region_name=REGION)
sts = boto3.client("sts", region_name=REGION)
rds_data = boto3.client("rds-data", region_name=REGION)
rds = boto3.client("rds", region_name=REGION)


class HttpError(Exception):
    def __init__(self, status, msg):
        super().__init__(msg)
        self.status = status


def _json(o):
    if isinstance(o, decimal.Decimal):
        return int(o) if o == o.to_integral_value() else float(o)
    if isinstance(o, (datetime.date, datetime.time)):  # datetime too; warehouse rows bring date and time
        return o.isoformat()
    raise TypeError(type(o))


def reply(status, body):
    return {"statusCode": status, "headers": {"content-type": "application/json"},
            "body": json.dumps(body, default=_json)}


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


# ---------- helpers ----------

def caller(event):
    claims = event["requestContext"]["authorizer"]["jwt"]["claims"]
    return claims["sub"]


def get_job(user, job):
    if not JOB_RE.match(job or ""):
        raise HttpError(400, "bad job id")
    item = jobs.get_item(Key={"pk": user, "sk": job}).get("Item")
    if not item:
        raise HttpError(404, "no such job")
    return item


def execution_state(item):
    """DynamoDB says RUNNING until MarkReady; Step Functions knows if it actually failed (no Catch, so redrive works)."""
    if item.get("status") != "RUNNING" or not item.get("execArn"):
        return item.get("status"), None
    ex = sfn.describe_execution(executionArn=item["execArn"])
    if ex["status"] in ("FAILED", "TIMED_OUT", "ABORTED"):
        return "FAILED", {"error": ex.get("error"), "cause": (ex.get("cause") or "")[:2000]}
    return "RUNNING", None


def warehouse_state(item):
    """MarkReady sets warehouse=LOADING; if the run then failed, the Glue load is what failed."""
    w = dict(item.get("warehouse") or {})
    if w.get("status") == "LOADING" and item.get("execArn"):
        ex = sfn.describe_execution(executionArn=item["execArn"])
        if ex["status"] in ("FAILED", "TIMED_OUT", "ABORTED"):
            w.update(status="FAILED", error=ex.get("error"), cause=(ex.get("cause") or "")[:1000])
    return w or None


def user_jobs(user):
    # ponytail: one DynamoDB page (1 MB, thousands of jobs); paginate when a user gets there
    return jobs.query(KeyConditionExpression="pk = :p", ExpressionAttributeValues={":p": user})["Items"]


def versions_by_table(items):
    """READY versioned jobs per table, oldest first: list position + 1 is the version number."""
    out = {}
    for i in sorted(items, key=lambda i: i.get("finishedAt", "")):
        if i.get("status") == "READY" and i.get("snapshotId"):
            out.setdefault(i["tableName"], []).append({
                "job": i["sk"], "snapshot": i["snapshotId"], "at": i.get("finishedAt"),
                "rows": i.get("rowsCurated"), "filename": i.get("filename")})
    return out


def dataset_of(item):
    """Jobs from before versioning own a table named <file>_<job[:6]>; newer ones share one table per file name."""
    if item.get("tableName", "").endswith("_" + item["sk"][:6]):
        return None
    return dataset_name(item.get("filename") or "dataset.csv")


def delete_prefix(prefix):
    keys = [o["Key"] for p in s3.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=prefix)
            for o in p.get("Contents", [])]
    for i in range(0, len(keys), 1000):
        s3.delete_objects(Bucket=BUCKET, Delete={"Objects": [{"Key": k} for k in keys[i:i + 1000]], "Quiet": True})


def body(event):
    try:
        return json.loads(event.get("body") or "{}")
    except ValueError:
        raise HttpError(400, "body must be JSON")


# ---------- uploads and jobs ----------

def take_upload_slot(sub):
    """Atomic per-user daily counter, in its own partition so it never shows up as a job. Deleting jobs doesn't
    give slots back. ponytail: one tiny item per user per active day stays forever; add a TTL if that ever matters."""
    try:
        jobs.update_item(Key={"pk": f"quota#{sub}", "sk": now()[:10]}, UpdateExpression="ADD n :one",
                         ConditionExpression="attribute_not_exists(n) OR n < :max",
                         ExpressionAttributeValues={":one": 1, ":max": UPLOADS_PER_DAY})
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        raise HttpError(429, f"Daily limit reached: {UPLOADS_PER_DAY} uploads per day. Try again tomorrow (UTC).")


def create_upload(event, sub):
    b = body(event)
    filename = str(b.get("filename") or "dataset.csv")[:200]
    size = int(b.get("size") or 0)
    if not 0 < size <= MAX_UPLOAD:
        raise HttpError(400, "file must be 1 byte to 100 MB")
    take_upload_slot(sub)
    job = uuid.uuid4().hex
    jobs.put_item(Item={"pk": sub, "sk": job, "status": "UPLOADING", "filename": filename,
                        "size": size, "createdAt": now()})
    post = s3.generate_presigned_post(
        BUCKET, f"raw/{sub}/{job}/source.csv",  # fixed name: no user text in the key, no URL-encoding surprises
        Conditions=[["content-length-range", 1, MAX_UPLOAD]], ExpiresIn=300)
    return 201, {"job": job, "upload": post}


def list_jobs(event, sub):
    items = user_jobs(sub)
    items.sort(key=lambda i: i.get("createdAt", ""), reverse=True)
    for i in items:
        i["status"], _ = execution_state(i) if i.get("status") == "RUNNING" else (i.get("status"), None)
        i["job"], i["user"] = i.pop("sk"), i.pop("pk")
        i.pop("gpk", None)
        i.pop("usage", None)
    return 200, {"jobs": items}


def timeline(exec_arn):
    """Stage timeline from the execution history: entered/exited times, retries, errors.
    Also counts billed state transitions: every state entered, plus every retry."""
    stages, order, current, events, transitions = {}, [], None, [], 0
    kw = {"executionArn": exec_arn, "maxResults": 1000}
    while True:  # one page covers a run; redrives append more
        page = sfn.get_execution_history(**kw)
        events += page["events"]
        if not page.get("nextToken"):
            break
        kw["nextToken"] = page["nextToken"]
    for e in events:
        t, ts = e["type"], e["timestamp"]
        if t.endswith("StateEntered"):
            transitions += 1
            current = e["stateEnteredEventDetails"]["name"]
            if current not in stages:
                order.append(current)
                stages[current] = {"name": current, "attempts": 0, "errors": []}
            stages[current].update(enteredAt=ts, exitedAt=None, status="RUNNING")
        elif t.endswith("StateExited"):
            s = stages[e["stateExitedEventDetails"]["name"]]
            s.update(exitedAt=ts, status="SUCCEEDED")
        elif t.endswith("Scheduled") and current:
            stages[current]["attempts"] += 1
            transitions += stages[current]["attempts"] > 1
        elif t.endswith(("Failed", "TimedOut")) and current:
            d = next((v for k, v in e.items() if k.endswith("EventDetails")), {})
            stages[current]["errors"].append({"at": ts, "error": d.get("error"), "cause": (d.get("cause") or "")[:500]})
            if t.startswith("Execution"):
                stages[current]["status"] = "FAILED"
        elif t == "ExecutionRedriven":
            stages.get(current, {}).update(status="REDRIVEN")
    return [stages[n] for n in order], transitions


def job_detail(event, sub):
    user = sub
    item = get_job(user, event["pathParameters"]["id"])
    item["status"], item["failure"] = execution_state(item)
    item["timeline"], transitions = timeline(item["execArn"]) if item.get("execArn") else ([], 0)
    item["warehouse"] = warehouse_state(item)
    if item.get("usage"):
        item["ticket"] = ticket(json.loads(item.pop("usage")), transitions, item["warehouse"])
    if item["status"] == "READY" and item.get("snapshotId"):
        vs = versions_by_table(user_jobs(user)).get(item["tableName"], [])
        item["version"] = {"number": next((n for n, v in enumerate(vs, 1) if v["job"] == item["sk"]), None),
                           "of": len(vs), "versions": vs}
    try:
        obj = s3.get_object(Bucket=BUCKET, Key=f"reports/{user}/{item['sk']}/quality.json")
        item["report"] = json.loads(obj["Body"].read())
    except ClientError as e:
        if e.response["Error"]["Code"] not in ("NoSuchKey", "AccessDenied"):
            raise
        item["report"] = None
    item["job"], item["user"] = item.pop("sk"), item.pop("pk")
    item.pop("gpk", None)
    return 200, item


def redrive(event, sub):
    user = sub
    item = get_job(user, event["pathParameters"]["id"])
    if execution_state(item)[0] != "FAILED" and (warehouse_state(item) or {}).get("status") != "FAILED":
        raise HttpError(409, "only failed runs can be redriven")
    sfn.redrive_execution(executionArn=item["execArn"])  # resumes at the failed state, earlier work is kept
    return 202, {"redriven": item["execArn"]}


def replay(event, sub):
    """New execution from the raw upload, as if S3 had sent the event again."""
    user = sub
    item = get_job(user, event["pathParameters"]["id"])
    if execution_state(item)[0] in ("RUNNING", "UPLOADING"):
        raise HttpError(409, "job is still running")
    key = f"raw/{user}/{item['sk']}/source.csv"
    try:
        s3.head_object(Bucket=BUCKET, Key=key)
    except ClientError:
        raise HttpError(410, "raw upload has expired (7-day lifecycle)")
    jobs.update_item(Key={"pk": user, "sk": item["sk"]}, UpdateExpression="SET #s = :q",
                     ExpressionAttributeNames={"#s": "status"}, ExpressionAttributeValues={":q": "QUEUED"})
    ex = sfn.start_execution(stateMachineArn=SM_ARN, name=f"replay-{item['sk']}-{int(time.time())}",
                             input=json.dumps({"detail": {"bucket": {"name": BUCKET}, "object": {"key": key}}}))
    return 202, {"execution": ex["executionArn"]}


def delete_job(event, sub):
    user = sub
    item = get_job(user, event["pathParameters"]["id"])
    if execution_state(item)[0] == "RUNNING":
        raise HttpError(409, "job is still running")
    job, ds = item["sk"], dataset_of(item)
    for prefix in ("raw", "staged", "quarantine", "curated", "reports"):  # curated/{user}/{job}/: pre-versioning tables
        delete_prefix(f"{prefix}/{user}/{job}/")
    tables = [f"stg_{job}"]
    if ds is None:
        tables.append(item.get("tableName"))
    elif not any(dataset_of(i) == ds for i in user_jobs(user) if i["sk"] != job):
        tables.append(ds)  # its last version: drop the table and its files. Otherwise the snapshot ages out via VACUUM.
        delete_prefix(f"curated/{user}/datasets/{ds}/")
        try:  # and its warehouse copy. ponytail: deleting only the newest version leaves that version in Aurora.
            wh_sql(f"DROP TABLE IF EXISTS {pg_name(db_name(user))}.{pg_name(ds)}")
        except Exception as e:  # noqa: BLE001 - the lake side is already gone; don't fail the delete over Aurora
            print(json.dumps({"level": "warn", "event": "warehouse.drop_failed", "job": job, "error": str(e)}))
    for table in filter(None, tables):
        try:
            glue.delete_table(DatabaseName=db_name(user), Name=table)
        except glue.exceptions.EntityNotFoundException:
            pass
    jobs.delete_item(Key={"pk": user, "sk": job})
    return 200, {"deleted": job}


def job_logs(event, sub):
    user = sub
    item = get_job(user, event["pathParameters"]["id"])
    start = datetime.datetime.fromisoformat(item["createdAt"]) - datetime.timedelta(minutes=5)
    qid = logs.start_query(
        logGroupNames=os.environ["LOG_GROUPS"].split(","),
        startTime=int(start.timestamp()), endTime=int(time.time()) + 60,
        queryString=f"fields @timestamp, @log, @message | filter @message like /{item['sk']}/ | sort @timestamp asc | limit 200",
    )["queryId"]  # job id is validated hex, so it is safe inside the query
    for _ in range(40):
        res = logs.get_query_results(queryId=qid)
        if res["status"] in ("Complete", "Failed", "Cancelled", "Timeout"):
            break
        time.sleep(0.5)
    lines = [{f["field"]: f["value"] for f in row} for row in res.get("results", [])]
    return 200, {"status": res["status"], "lines": [
        {"at": l.get("@timestamp"), "fn": l.get("@log", "").rsplit("/", 1)[-1], "msg": l.get("@message", "")} for l in lines]}


# ---------- tables and SQL (tenant isolation by IAM) ----------

def list_tables(event, sub):
    try:
        pages = glue.get_paginator("get_tables").paginate(DatabaseName=db_name(sub))
        tables = [t for p in pages for t in p["TableList"] if not t["Name"].startswith("stg_")]
    except glue.exceptions.EntityNotFoundException:
        tables = []
    versions = versions_by_table(user_jobs(sub))
    return 200, {"database": db_name(sub), "tables": [
        {"name": t["Name"], "columns": [{"name": c["Name"], "type": c["Type"]} for c in t["StorageDescriptor"]["Columns"]],
         "createdAt": t.get("CreateTime"), "versions": versions.get(t["Name"], [])} for t in tables]}


def session_policy(sub):
    """Narrows the query role to this user's Glue database and S3 prefixes. Effective rights = role AND this."""
    acct = os.environ["QUERY_ROLE_ARN"].split(":")[4]
    db, b = db_name(sub), f"arn:aws:s3:::{BUCKET}"
    glue_arn = f"arn:aws:glue:{REGION}:{acct}"
    return json.dumps({"Version": "2012-10-17", "Statement": [
        {"Effect": "Allow", "Action": ["athena:StartQueryExecution", "athena:GetQueryExecution",
                                       "athena:GetQueryResults", "athena:StopQueryExecution"],
         "Resource": f"arn:aws:athena:{REGION}:{acct}:workgroup/{os.environ['USERS_WORKGROUP']}"},
        {"Effect": "Allow", "Action": ["glue:GetDatabase", "glue:GetTable", "glue:GetTables", "glue:GetPartitions"],
         "Resource": [f"{glue_arn}:catalog", f"{glue_arn}:database/{db}", f"{glue_arn}:table/{db}/*"]},
        {"Effect": "Allow", "Action": ["s3:GetBucketLocation", "s3:ListBucketMultipartUploads"], "Resource": b},
        {"Effect": "Allow", "Action": "s3:ListBucket", "Resource": b,
         "Condition": {"StringLike": {"s3:prefix": [f"curated/{sub}/*", f"athena-results/users/{sub}/*"]}}},
        {"Effect": "Allow", "Action": "s3:GetObject", "Resource": f"{b}/curated/{sub}/*"},
        {"Effect": "Allow", "Action": ["s3:GetObject", "s3:PutObject", "s3:AbortMultipartUpload",
                                       "s3:ListMultipartUploadParts"], "Resource": f"{b}/athena-results/users/{sub}/*"},
    ]}, separators=(",", ":"))


def user_athena(sub):
    c = sts.assume_role(RoleArn=os.environ["QUERY_ROLE_ARN"], RoleSessionName=f"u-{sub}"[:64],
                        Policy=session_policy(sub), DurationSeconds=900)["Credentials"]
    return boto3.client("athena", region_name=REGION, aws_access_key_id=c["AccessKeyId"],
                        aws_secret_access_key=c["SecretAccessKey"], aws_session_token=c["SessionToken"])


def start_query(event, sub):
    sql = str(body(event).get("sql") or "").strip().rstrip(";")
    if not sql or len(sql) > 20000:
        raise HttpError(400, "sql must be 1-20000 characters")
    try:
        qid = user_athena(sub).start_query_execution(
            QueryString=sql, WorkGroup=os.environ["USERS_WORKGROUP"],
            QueryExecutionContext={"Database": db_name(sub)},
            ResultConfiguration={"OutputLocation": f"s3://{BUCKET}/athena-results/users/{sub}/"},
        )["QueryExecutionId"]
    except ClientError as e:
        raise HttpError(400, e.response["Error"]["Message"])
    return 202, {"queryId": qid}


def query_result(event, sub):
    qid = event["pathParameters"]["qid"]
    if not QID_RE.match(qid):
        raise HttpError(400, "bad query id")
    athena = user_athena(sub)
    q = athena.get_query_execution(QueryExecutionId=qid)["QueryExecution"]
    if not q["ResultConfiguration"]["OutputLocation"].startswith(f"s3://{BUCKET}/athena-results/users/{sub}/"):
        raise HttpError(404, "no such query")  # same workgroup, someone else's query
    st, stats = q["Status"], q.get("Statistics", {})
    out = {"state": st["State"], "error": st.get("StateChangeReason"),
           "scannedBytes": stats.get("DataScannedInBytes", 0), "engineMs": stats.get("EngineExecutionTimeInMillis"),
           "costUsd": athena_cost_usd([stats.get("DataScannedInBytes", 0)])}
    if st["State"] == "SUCCEEDED":
        try:
            res = athena.get_query_results(QueryExecutionId=qid, MaxResults=500)
        except ClientError as e:
            raise HttpError(403, e.response["Error"]["Message"])
        rows = [[c.get("VarCharValue") for c in r["Data"]] for r in res["ResultSet"]["Rows"]]
        out["columns"] = [c["Name"] for c in res["ResultSet"]["ResultSetMetadata"]["ColumnInfo"]]
        out["rows"] = rows[1:] if rows and rows[0] == out["columns"] else rows  # SELECT results repeat the header row
        out["truncated"] = bool(res.get("NextToken"))
    return 200, out


# ---------- health, monitoring, cost: each user sees only their own ----------

def _pct(sorted_values, p):
    return sorted_values[max(0, math.ceil(p / 100 * len(sorted_values)) - 1)] if sorted_values else None


def _seconds(i):
    a, b = (datetime.datetime.fromisoformat(i[k]) for k in ("startedAt", "finishedAt"))
    return round((b - a).total_seconds(), 1)


def my_health(sub):
    """The last 7 days of this user's own jobs, from DynamoDB only."""
    since = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=7)).isoformat()
    items = [i for i in user_jobs(sub) if i.get("createdAt", "") >= since]
    for i in items:
        i["status"] = execution_state(i)[0]
    done = [i for i in items if i["status"] == "READY"]
    failed = sorted((i for i in items if i["status"] == "FAILED"), key=lambda i: i.get("createdAt", ""), reverse=True)
    secs = sorted(_seconds(i) for i in done if i.get("startedAt") and i.get("finishedAt"))
    # ponytail: priced at 9 transitions (a run with no retries); the job page counts the real number
    spend = sum(ticket(json.loads(i["usage"]), warehouse=i.get("warehouse"))["totalUsd"] for i in done if i.get("usage"))
    return {"window": "7d", "runs": len(items), "ready": len(done), "failed": len(failed),
            "running": sum(i["status"] in ("RUNNING", "QUEUED", "UPLOADING") for i in items),
            "successRate": round(100 * len(done) / (len(done) + len(failed)), 1) if done or failed else None,
            "p50Seconds": _pct(secs, 50), "p95Seconds": _pct(secs, 95),
            "rowsIn": sum(int(i.get("rowsTotal", 0)) for i in done),
            "rowsQuarantined": sum(int(i.get("rowsQuarantined", 0)) for i in done),
            "avgQuality": round(sum(float(i.get("qualityScore", 0)) for i in done) / len(done), 1) if done else None,
            "spendUsd": spend,
            "failures": [{"job": i["sk"], "filename": i.get("filename"), "at": i.get("createdAt")} for i in failed[:5]]}


def health(event, sub):
    return 200, {"mine": my_health(sub)}


# ---------- lake browser and rejected rows ----------

ZONES = {"raw": 7, "staged": 7, "quarantine": 30, "curated": None, "reports": 30}  # days kept (storage.tf lifecycle)
DOWNLOADABLE = ("raw", "quarantine", "reports", "curated")


def lake(event, sub):
    names = {i["sk"]: i.get("filename") for i in user_jobs(sub)}
    zones = []
    for zone, days in ZONES.items():
        prefix, objs = f"{zone}/{sub}/", []
        # ponytail: first 1000 objects per zone; a "show more" cursor when someone has that many files
        for page in s3.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=prefix,
                                                                  PaginationConfig={"MaxItems": 1000}):
            for o in page.get("Contents", []):
                path = o["Key"][len(prefix):]
                head = path.split("/")
                job = head[0] if JOB_RE.match(head[0]) else None
                objs.append({"key": o["Key"], "path": path, "size": o["Size"], "modified": o["LastModified"],
                             "job": job, "filename": names.get(job),
                             "dataset": head[1] if head[0] == "datasets" and len(head) > 1 else None})
        zones.append({"zone": zone, "prefix": prefix, "expiresDays": days, "count": len(objs),
                      "bytes": sum(o["size"] for o in objs), "objects": objs})
    return 200, {"bucket": BUCKET, "zones": zones}


def lake_download(event, sub):
    key = (event.get("queryStringParameters") or {}).get("key") or ""
    if ".." in key or not any(key.startswith(f"{z}/{sub}/") for z in DOWNLOADABLE):
        raise HttpError(403, "not one of your files")
    url = s3.generate_presigned_url("get_object", ExpiresIn=300, Params={
        "Bucket": BUCKET, "Key": key,
        "ResponseContentDisposition": f'attachment; filename="{key.rsplit("/", 1)[-1]}"'})
    return 200, {"url": url}


def rejected(event, sub):
    """Quarantined rows across this user's newest 20 jobs that had any."""
    items = sorted((i for i in user_jobs(sub) if int(i.get("rowsQuarantined", 0)) > 0),
                   key=lambda i: i.get("createdAt", ""), reverse=True)[:20]
    out, reasons = [], collections.Counter()
    for i in items:
        try:  # first 256 KB is plenty for 100 sample rows; the full file is on the Lake page
            raw = s3.get_object(Bucket=BUCKET, Key=f"quarantine/{sub}/{i['sk']}/rows.csv",
                                Range="bytes=0-262143")["Body"].read().decode("utf-8", "replace")
        except ClientError:
            continue  # expired (30-day lifecycle)
        rows = list(csv.reader(io.StringIO(raw)))[1:101]
        rows = [r for r in rows if len(r) == 3]
        reasons.update(r[1] for r in rows)
        out.append({"job": i["sk"], "filename": i.get("filename"), "at": i.get("createdAt"),
                    "count": int(i.get("rowsQuarantined", 0)), "key": f"quarantine/{sub}/{i['sk']}/rows.csv",
                    "rows": [{"line": int(r[0]), "reason": r[1], "raw": r[2]} for r in rows]})
    return 200, {"jobs": out, "reasons": reasons.most_common()}


# ---------- table detail: Glue + the Iceberg metadata file, no Athena query needed ----------

def iceberg_metadata(location):
    b, key = location[len("s3://"):].split("/", 1)
    raw = s3.get_object(Bucket=b, Key=key)["Body"].read()
    return json.loads(gzip.decompress(raw) if key.endswith(".gz.metadata.json") else raw)


def table_detail(event, sub):
    name = event["pathParameters"]["name"]
    if not NAME_RE.match(name) or name.startswith("stg_"):
        raise HttpError(400, "bad table name")
    try:
        t = glue.get_table(DatabaseName=db_name(sub), Name=name)["Table"]
    except glue.exceptions.EntityNotFoundException:
        raise HttpError(404, "no such table")
    params, sd = t.get("Parameters", {}), t["StorageDescriptor"]
    items = user_jobs(sub)
    versions = versions_by_table(items).get(name, [])
    out = {"name": name, "database": db_name(sub), "location": sd.get("Location"), "createdAt": t.get("CreateTime"),
           "columns": [{"name": c["Name"], "type": c["Type"]} for c in sd["Columns"]],
           "format": "Iceberg" if params.get("table_type", "").upper() == "ICEBERG" else "Parquet (before versioning)",
           "versions": versions, "snapshots": [], "partitioning": [], "warehouse": None}
    if params.get("metadata_location"):
        m = iceberg_metadata(params["metadata_location"])
        spec = next((p for p in m.get("partition-specs", []) if p.get("spec-id") == m.get("default-spec-id")), {})
        out.update(formatVersion=m.get("format-version"), currentSnapshot=str(m.get("current-snapshot-id")),
                   location=m.get("location"), partitioning=[f.get("name") for f in spec.get("fields", [])],
                   properties={k: v for k, v in m.get("properties", {}).items() if not k.startswith("write.object")})
        by_snap = {v["snapshot"]: n for n, v in enumerate(versions, 1)}
        for snap in m.get("snapshots", []):
            sm = snap.get("summary", {})
            sid = str(snap["snapshot-id"])
            out["snapshots"].append({
                "id": sid, "parent": str(snap["parent-snapshot-id"]) if snap.get("parent-snapshot-id") else None,
                "at": datetime.datetime.fromtimestamp(snap["timestamp-ms"] / 1000, datetime.timezone.utc),
                "operation": sm.get("operation"), "version": by_snap.get(sid),
                **{k: int(sm[f]) if f in sm else None for k, f in (
                    ("addedRecords", "added-records"), ("deletedRecords", "deleted-records"),
                    ("totalRecords", "total-records"), ("totalDataFiles", "total-data-files"),
                    ("totalBytes", "total-files-size"))}})
    latest = max((i for i in items if i.get("tableName") == name and i.get("warehouse")),
                 key=lambda i: i.get("finishedAt", ""), default=None)
    if latest:
        out["warehouse"] = {"table": f"{db_name(sub)}.{name}", "job": latest["sk"], **warehouse_state(latest)}
    return 200, out


# ---------- warehouse: Aurora PostgreSQL through the Data API ----------

def pg_name(name):
    if not NAME_RE.match(name or "") or len(name) > 63:
        raise HttpError(400, "bad name")
    return f'"{name}"'


_wh = None  # one connection per warm Lambda container; the IAM token only matters at connect time


def wh_sql(sql, **params):
    """One statement as the warehouse's owner role, over TLS with a 15-minute IAM token (the express cluster has no
    password). Isolation is the API's job here, not IAM's: every statement names the caller's own schema (from the JWT
    sub) with validated, quoted identifiers, and users never send SQL."""
    global _wh
    import pg8000.native  # from the droplake-pg8000 layer
    for attempt in (1, 2):
        try:
            if _wh is None:
                token = rds.generate_db_auth_token(DBHostname=os.environ["WH_HOST"], Port=5432, DBUsername=os.environ["WH_USER"])
                _wh = pg8000.native.Connection(os.environ["WH_USER"], host=os.environ["WH_HOST"], database="postgres",
                                               password=token, ssl_context=ssl.create_default_context(), timeout=20)
            rows = _wh.run(sql, **params)
            cols = [c["name"] for c in _wh.columns or []]
            return cols, [dict(zip(cols, r)) for r in rows or []]
        except pg8000.native.DatabaseError as e:
            msg = e.args[0].get("M", "") if e.args and isinstance(e.args[0], dict) else str(e)
            if "does not exist" in msg:
                raise HttpError(404, msg)
            raise
        except (pg8000.native.InterfaceError, OSError, TimeoutError) as e:
            _wh = None  # stale after a pause, or still waking up
            if attempt == 2:
                print(json.dumps({"level": "warn", "event": "warehouse.connect_failed", "error": repr(e)[:300]}))
                raise HttpError(503, "The warehouse is waking up from its pause. Try again in about 15 seconds.")


def warehouse(event, sub):
    schema = db_name(sub)
    _, tables = wh_sql("SELECT c.relname AS name, obj_description(c.oid) AS meta FROM pg_class c "
                       "JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = :s AND c.relkind = 'r' "
                       "ORDER BY 1", s=schema)
    _, cols = wh_sql("SELECT table_name, column_name, data_type FROM information_schema.columns "
                     "WHERE table_schema = :s ORDER BY table_name, ordinal_position", s=schema)
    counts = {}
    if tables:
        _, rows = wh_sql(" UNION ALL ".join(f"SELECT '{t['name']}' AS t, count(*) AS n FROM {pg_name(schema)}.{pg_name(t['name'])}"
                                            for t in tables if NAME_RE.match(t["name"])))
        counts = {r["t"]: r["n"] for r in rows}
    versions = versions_by_table(user_jobs(sub))
    out = []
    for t in tables:
        meta = json.loads(t["meta"]) if (t.get("meta") or "").startswith("{") else {}
        vs = versions.get(t["name"], [])
        out.append({"name": t["name"], "rows": counts.get(t["name"]), "loaded": meta,
                    "version": next((n for n, v in enumerate(vs, 1) if v["job"] == meta.get("job")), None),
                    "versions": len(vs),
                    "columns": [{"name": c["column_name"], "type": c["data_type"]} for c in cols if c["table_name"] == t["name"]]})
    c = rds.describe_db_clusters(DBClusterIdentifier=os.environ["WH_CLUSTER_ID"])["DBClusters"][0]
    return 200, {"schema": schema, "tables": out, "cluster": {
        "engine": f"Aurora PostgreSQL {c['EngineVersion']}", "status": c["Status"],
        "minAcu": c["ServerlessV2ScalingConfiguration"].get("MinCapacity"),
        "maxAcu": c["ServerlessV2ScalingConfiguration"].get("MaxCapacity"),
        "pauseAfterSeconds": c["ServerlessV2ScalingConfiguration"].get("SecondsUntilAutoPause")}}


def warehouse_table(event, sub):
    target = f"{pg_name(db_name(sub))}.{pg_name(event['pathParameters']['name'])}"
    cols, rows = wh_sql(f"SELECT * FROM {target} LIMIT 100")
    return 200, {"columns": cols, "rows": [[r.get(c) for c in cols] for r in rows], "limit": 100}


def monitoring(event, sub):
    loads = sorted((i for i in user_jobs(sub) if i.get("warehouse")), key=lambda i: i.get("finishedAt", ""), reverse=True)[:20]
    mine = [{"job": i["sk"], "filename": i.get("filename"), "table": i.get("tableName"), "finishedAt": i.get("finishedAt"),
             **warehouse_state(i)} for i in loads]
    return 200, {"mine": mine}


CATEGORY = (("Step Functions", "Step Functions"), ("Lambda", "Lambda"), ("Athena", "Athena"), ("S3", "S3"),
            ("Glue Data", "Glue"), ("Glue warehouse", "Glue"), ("Aurora", "Aurora"))


def cost(event, sub):
    since = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=30)).isoformat()
    days, by = collections.defaultdict(lambda: {"usd": 0.0, "runs": 0}), collections.Counter()
    for i in user_jobs(sub):
        if i.get("status") != "READY" or not i.get("usage") or i.get("finishedAt", "") < since:
            continue
        t = ticket(json.loads(i["usage"]), PIPELINE_STATES, i.get("warehouse"))
        d = days[i["finishedAt"][:10]]
        d["usd"] += t["totalUsd"]
        d["runs"] += 1
        for line in t["lines"]:
            by[next((c for p, c in CATEGORY if line["item"].startswith(p)), "Other")] += line["usd"]
    mine = {"window": "30d", "days": [{"date": k, **v} for k, v in sorted(days.items())],
            "byService": dict(by.most_common()), "totalUsd": sum(by.values()), "runs": sum(d["runs"] for d in days.values())}
    return 200, {"mine": mine}


ROUTES = {
    "POST /uploads": create_upload,
    "GET /jobs": list_jobs,
    "GET /jobs/{id}": job_detail,
    "DELETE /jobs/{id}": delete_job,
    "POST /jobs/{id}/redrive": redrive,
    "POST /jobs/{id}/replay": replay,
    "GET /jobs/{id}/logs": job_logs,
    "GET /tables": list_tables,
    "POST /query": start_query,
    "GET /query/{qid}": query_result,
    "GET /health": health,
    "GET /lake": lake,
    "GET /lake/download": lake_download,
    "GET /rejected": rejected,
    "GET /tables/{name}": table_detail,
    "GET /warehouse": warehouse,
    "GET /warehouse/{name}": warehouse_table,
    "GET /monitoring": monitoring,
    "GET /cost": cost,
}


def handler(event, _ctx):
    try:
        status, out = ROUTES[event["routeKey"]](event, caller(event))
        return reply(status, out)
    except HttpError as e:
        return reply(e.status, {"message": str(e)})
    except Exception as e:  # log the detail, show the user a request id
        print(json.dumps({"level": "error", "route": event.get("routeKey"), "error": repr(e)}))
        return reply(500, {"message": "internal error", "requestId": event.get("requestContext", {}).get("requestId")})
