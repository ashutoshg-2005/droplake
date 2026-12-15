"""Post-deploy check against the real stack. Not collected by pytest.

    $env:AWS_PROFILE="droplake"; .venv\\Scripts\\python tests\\smoke.py

1. Two fake users each upload a sample; both runs must reach READY and reconcile.
2. User B's SQL against user A's table must fail (IAM session policy), A's own query must work.
3. A binary file renamed .csv must FAIL with a readable error.
4. B uploads an edited clean_sales.csv: it becomes version 2 of the same table, with the right diff, a new column,
   time travel back to version 1, a cost ticket, and B's own health numbers.
Everything it creates is deleted through the API's own DELETE route; deleting the last version drops the table.
"""
import json
import os
import subprocess
import sys
import time
import uuid

import boto3

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
out = json.loads(subprocess.run(["terraform", f"-chdir={ROOT}/infra", "output", "-json"],
                                capture_output=True, text=True, check=True).stdout)
BUCKET = out["data_bucket"]["value"]
REGION = "eu-north-1"
s3 = boto3.client("s3", region_name=REGION)
lam = boto3.client("lambda", region_name=REGION)
glue = boto3.client("glue", region_name=REGION)


def call(route, sub, path=None, body=None):
    """Invoke the API Lambda exactly as API Gateway would after the JWT authorizer passed."""
    ev = {"routeKey": route, "pathParameters": path or {}, "queryStringParameters": None,
          "body": json.dumps(body) if body is not None else None,
          "requestContext": {"requestId": "smoke", "authorizer": {"jwt": {"claims": {"sub": sub}}}}}
    res = json.loads(lam.invoke(FunctionName="droplake-api", Payload=json.dumps(ev))["Payload"].read())
    return res["statusCode"], json.loads(res["body"])


def upload(sub, path, filename):
    st, r = call("POST /uploads", sub, body={"filename": filename, "size": os.path.getsize(path)})
    assert st == 201, r
    s3.upload_file(path, BUCKET, r["upload"]["fields"]["key"])  # same key the browser's presigned POST would use
    return r["job"]


def wait(sub, job, timeout=300):
    end = time.time() + timeout
    while time.time() < end:
        st, j = call("GET /jobs/{id}", sub, {"id": job})
        if j.get("status") in ("READY", "FAILED"):
            return j
        time.sleep(5)
    raise TimeoutError(f"{job} still {j.get('status')}")


def wait_warehouse(sub, job, timeout=420):
    """The Glue load runs after READY; the first one of the day also wakes Aurora."""
    end = time.time() + timeout
    while time.time() < end:
        st, j = call("GET /jobs/{id}", sub, {"id": job})
        if (j.get("warehouse") or {}).get("status") in ("LOADED", "FAILED"):
            return j
        time.sleep(10)
    raise TimeoutError(f"{job} warehouse still {(j.get('warehouse') or {}).get('status')}")


def query(sub, sql):
    st, r = call("POST /query", sub, body={"sql": sql})
    if st != 202:
        return {"state": "REJECTED", "error": r.get("message")}
    for _ in range(60):
        st, q = call("GET /query/{qid}", sub, {"qid": r["queryId"]})
        if q["state"] in ("SUCCEEDED", "FAILED", "CANCELLED"):
            return q
        time.sleep(1)
    raise TimeoutError(sql)


def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name + (f"  ({detail})" if detail else ""))
    return ok


a, b = str(uuid.uuid4()), str(uuid.uuid4())
created = []
results = []
try:
    ja = upload(a, f"{ROOT}/samples/messy_students.csv", "messy_students.csv")
    jb = upload(b, f"{ROOT}/samples/clean_sales.csv", "clean_sales.csv")
    bad = f"{os.environ.get('TEMP', '/tmp')}/not_really.csv"
    with open(bad, "wb") as f:
        f.write(os.urandom(2048) + b"\x00")
    jc = upload(a, bad, "not_really.csv")
    created += [(a, ja), (b, jb), (a, jc)]

    A, B, C = wait(a, ja), wait(b, jb), wait(a, jc)
    rep = A.get("report") or {}
    results.append(check("messy_students reaches READY", A["status"] == "READY", A.get("failure")))
    results.append(check("messy_students reconciles, 2 rows quarantined",
                         rep.get("reconciled") is True and rep.get("rows_quarantined") == 2,
                         f"total={rep.get('rows_total')} curated={rep.get('rows_curated')} q={rep.get('rows_quarantined')} score={rep.get('quality_score')}"))
    results.append(check("clean_sales reaches READY with 20 rows", B["status"] == "READY" and B.get("rowsCurated") == 20,
                         f"rows={B.get('rowsCurated')}"))
    results.append(check("binary upload FAILS with a readable error",
                         C["status"] == "FAILED" and "BadFileError" in json.dumps(C.get("failure")), C.get("failure", {}).get("error")))
    results.append(check("timeline lists every stage", [s["name"] for s in A["timeline"]][:7] ==
                         ["Parse", "Claim", "Standardize", "Curate", "Profile", "Report", "MarkReady"]))
    B = wait_warehouse(b, jb)  # v1 must land in Aurora before v2 starts: two loads of one table race (last commit wins)
    results.append(check("Glue loads version 1 into Aurora", B["warehouse"]["status"] == "LOADED", B["warehouse"]))

    if A["status"] != "READY":
        raise SystemExit("pipeline did not finish; skipping the isolation check")
    own = f'SELECT count(*) AS n FROM "{A["dbName"]}"."{A["tableName"]}"'
    q = query(a, own)
    results.append(check("owner can query own table", q["state"] == "SUCCEEDED" and q["rows"] == [[str(A["rowsCurated"])]],
                         f"{q['state']} {q.get('rows')} scanned={q.get('scannedBytes')}"))
    q = query(b, own)
    results.append(check("other user is denied by IAM", q["state"] in ("FAILED", "REJECTED"), (q.get("error") or "")[:160]))

    # version 2 of clean_sales: first row edited, last row dropped, a new column
    lines = open(f"{ROOT}/samples/clean_sales.csv", encoding="utf-8").read().splitlines()
    first = lines[1].split(",")
    first[4] = str(int(first[4]) + 1)
    v2 = [lines[0] + ",channel"] + [",".join(first) + ",web"] + [l + ",web" for l in lines[2:-1]]
    edited = f"{os.environ.get('TEMP', '/tmp')}/clean_sales.csv"
    with open(edited, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(v2) + "\n")
    jb2 = upload(b, edited, "clean_sales.csv")
    created.append((b, jb2))
    B2 = wait(b, jb2)
    ver = (B2.get("report") or {}).get("version") or {}
    results.append(check("same file name becomes version 2 of the same table",
                         B2["status"] == "READY" and B2.get("tableName") == B["tableName"] and
                         (B2.get("version") or {}).get("number") == 2 and ver.get("previous") == B.get("snapshotId"),
                         f"{B2['status']} {B2.get('failure')} table={B2.get('tableName')} version={B2.get('version', {}).get('number')}"))
    results.append(check("diff: 1 row added, 2 removed, column 'channel' added",
                         ver.get("diff") == {"rows_added": 1, "rows_removed": 2} and ver.get("added") == ["channel"], ver))
    t = f'"{B["dbName"]}"."{B["tableName"]}"'
    old, new = query(b, f"SELECT count(*) FROM {t} FOR VERSION AS OF {B['snapshotId']}"), query(b, f"SELECT count(*) FROM {t}")
    results.append(check("time travel: version 1 has 20 rows, current has 19",
                         old.get("rows") == [["20"]] and new.get("rows") == [["19"]], f"{old.get('rows') or old.get('error')} {new.get('rows')}"))
    cols = ", ".join(f'"{c["name"]}"' for c in B2["report"]["columns"] if c["name"] not in ver.get("added", []))
    side = lambda x, y: f"SELECT {cols} FROM {t} FOR VERSION AS OF {x} EXCEPT SELECT {cols} FROM {t} FOR VERSION AS OF {y}"
    ch = query(b, f"SELECT 'added' AS \"change\", d.* FROM ({side(ver.get('snapshot'), ver.get('previous'))}) d "
                  f"UNION ALL SELECT 'removed', d.* FROM ({side(ver.get('previous'), ver.get('snapshot'))}) d LIMIT 200")
    results.append(check("the portal's changed-rows query runs (same SQL as the job page)",
                         sorted(r[0] for r in ch.get("rows") or []) == ["added", "removed", "removed"], ch.get("error") or ch.get("rows")))
    tk = B2.get("ticket") or {}
    free = [l for l in tk.get("lines", []) if l["item"] == "Athena add columns"]
    results.append(check("ticket itemises the run, DDL free", tk.get("totalUsd", 0) > 0 and len(tk.get("lines", [])) >= 8
                         and free and free[0]["usd"] == 0, f"${tk.get('totalUsd', 0):.6f} in {len(tk.get('lines', []))} lines"))
    B2 = wait_warehouse(b, jb2)
    st, w = call("GET /warehouse", b)
    wt = next((x for x in w.get("tables", []) if x["name"] == B["tableName"]), {}) if st == 200 else {}
    results.append(check("warehouse holds version 2: 19 rows, same snapshot",
                         wt.get("rows") == 19 and wt.get("version") == 2 and wt.get("loaded", {}).get("snapshot") == B2.get("snapshotId"),
                         f"{st} {wt or w}"))
    st, pv = call("GET /warehouse/{name}", b, {"name": B["tableName"]})
    results.append(check("warehouse preview has the new column", st == 200 and "channel" in pv.get("columns", []), f"{st} {pv.get('columns')}"))
    st, wa = call("GET /warehouse", a)
    results.append(check("warehouse shows each user only their own schema",
                         st == 200 and B["tableName"] not in [x["name"] for x in wa.get("tables", [])], f"{st} {[x['name'] for x in wa.get('tables', [])]}"))
    st, td = call("GET /tables/{name}", b, {"name": B["tableName"]})
    apps = [x for x in td.get("snapshots", []) if x.get("version")]
    results.append(check("table detail reads Iceberg metadata: 2 versions",
                         st == 200 and len(td.get("versions", [])) == 2 and [x["version"] for x in apps] == [1, 2]
                         and apps[-1]["totalRecords"] == 19, f"{st} {[(x['operation'], x['version'], x['totalRecords']) for x in td.get('snapshots', [])]}"))
    st, lk = call("GET /lake", b)
    zones = {z["zone"]: z["count"] for z in lk.get("zones", [])}
    results.append(check("lake lists every zone", st == 200 and zones.get("raw") == 2 and zones.get("curated", 0) > 0, zones))
    ev = {"queryStringParameters": {"key": f"raw/{a}/{ja}/source.csv"}}
    res = json.loads(lam.invoke(FunctionName="droplake-api", Payload=json.dumps({
        "routeKey": "GET /lake/download", "pathParameters": {}, **ev, "body": None,
        "requestContext": {"requestId": "smoke", "authorizer": {"jwt": {"claims": {"sub": b}}}}}))["Payload"].read())
    results.append(check("download link refused for another user's file", res["statusCode"] == 403, res["statusCode"]))
    st, rj = call("GET /rejected", a)
    results.append(check("rejected rows: messy_students has 2", st == 200 and sum(len(j["rows"]) for j in rj.get("jobs", [])) == 2,
                         rj.get("reasons")))
    st, mo = call("GET /monitoring", b)
    results.append(check("monitoring lists own loads, no system view",
                         st == 200 and [m["status"] for m in mo["mine"]] == ["LOADED", "LOADED"] and list(mo) == ["mine"], mo.get("mine")))
    st, co = call("GET /cost", b)
    results.append(check("cost: own fares for 2 runs, nobody else's", st == 200 and co["mine"]["runs"] == 2 and list(co) == ["mine"],
                         f"${co.get('mine', {}).get('totalUsd', 0):.6f} {co.get('mine', {}).get('byService')}"))
    st, h = call("GET /health", b)
    results.append(check("health shows only the caller's own runs",
                         st == 200 and h["mine"]["ready"] == 2 and list(h) == ["mine"], f"{st} {h.get('mine', h)}"))
finally:
    for sub, job in created:
        st, _ = call("DELETE /jobs/{id}", sub, {"id": job})
        print(f"cleanup {job}: {st}")
    for sub in {a, b}:
        db = "dl_" + "".join(c for c in sub.lower() if c.isalnum())[:40]
        try:
            left = [t["Name"] for t in glue.get_tables(DatabaseName=db)["TableList"]]
            results.append(check(f"deleting every version drops the tables ({db[:11]}...)", not left, left))
            glue.delete_database(Name=db)
        except glue.exceptions.EntityNotFoundException:
            pass

sys.exit(0 if results and all(results) else 1)
