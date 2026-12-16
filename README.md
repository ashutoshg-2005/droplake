# DropLake

[![ci](https://github.com/ashutoshg-2005/droplake/actions/workflows/ci.yml/badge.svg)](https://github.com/ashutoshg-2005/droplake/actions/workflows/ci.yml)
![AWS](https://img.shields.io/badge/AWS-serverless-FF9900?logo=amazonwebservices&logoColor=white)
![Terraform](https://img.shields.io/badge/IaC-Terraform-7B42BC?logo=terraform&logoColor=white)
![Python](https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white)
![Next.js](https://img.shields.io/badge/Next.js-static%20export-000000?logo=nextdotjs&logoColor=white)

**CSV in. Queryable table out.** Drop a messy spreadsheet into the browser and a serverless pipeline on AWS turns it into a typed, quality-checked, versioned table in about seven seconds: an Apache Iceberg table you can query and time-travel with SQL, plus a copy of the latest version in an Aurora PostgreSQL warehouse. An ops portal shows every stage as it runs, so nobody has to open the AWS console.

**Live demo:** https://d2ki184e9apjji.cloudfront.net (sign up with any email; 25 uploads per user per day)

https://github.com/user-attachments/assets/e07f8ac3-7bb4-416b-b672-9da1b9cdda3a

*44-second narrated demo, with captions. Also in the repo as [`docs/demo.mp4`](docs/demo.mp4).*

---

## Contents

- [Features](#features)
- [Architecture](#architecture)
- [What happens to a file](#what-happens-to-a-file)
- [Design decisions](#design-decisions)
- [Security](#security)
- [Testing](#testing)
- [Cost](#cost)
- [Getting started](#getting-started)
- [CI/CD](#cicd)
- [Project structure](#project-structure)
- [Limitations and next steps](#limitations-and-next-steps)

## Features

| | |
|---|---|
| **Upload** | Drag and drop up to 100 MB. The browser sends the file straight to S3 with a presigned POST, so it never passes through a Lambda. |
| **Live run view** | Every pipeline stop (Parse → Claim → Standardize → Curate → Profile → Report → MarkReady → Warehouse) with its time, retries and errors, read from the Step Functions execution history. |
| **Messy data handled** | Encoding and delimiter detection, header cleanup, type inference (ints, doubles, booleans, several date and timestamp formats, day-first vs month-first). A bad cell becomes NULL instead of failing the job. |
| **Quarantine with reasons** | Rows with the wrong number of fields are set aside with the line number and the reason, and every row is accounted for: `rows in = rows in the table + rows quarantined`, or the run fails. |
| **Versions and time travel** | Uploading the same file name again creates version 2 of the same Iceberg table, shows what changed (rows added and removed, new columns), and keeps version 1 queryable with `FOR VERSION AS OF`. |
| **SQL console** | Athena queries in the browser, capped at 100 MB scanned each, with bytes scanned and cost shown per query. |
| **Warehouse** | A Glue job copies each new version into Aurora PostgreSQL Serverless in one transaction. The cluster pauses itself after 5 idle minutes. |
| **Per-run fare** | Each job prints an itemised bill for that run (Lambda milliseconds, Athena bytes, Step Functions transitions, Glue seconds), usually a fraction of a cent. |
| **Lake browser, lineage, health, cost** | See every file a run produced, trace a row from upload to table, and track your own success rate, p50/p95 run time and spend. |
| **Private by design** | Every page shows only the signed-in user's own data. There is no admin view into other users' data. |

## Architecture

```mermaid
flowchart LR
  B[Browser<br/>Next.js on CloudFront] -- "JWT (Cognito)" --> API[HTTP API<br/>JWT authorizer]
  API --> L[api Lambda]
  L -- presigned POST --> B
  B -- "upload ≤100 MB" --> S3[(S3 raw/)]
  S3 -- Object Created --> EB[EventBridge rule<br/>retries + SQS DLQ]
  EB --> SF{{Step Functions}}
  SF --> C[Claim<br/>DynamoDB conditional write]
  C --> ST[Standardize<br/>Lambda]
  ST --> CU[Curate<br/>Lambda → Athena: new Iceberg snapshot]
  CU --> PR[Profile<br/>Lambda → Athena]
  PR --> RE[Report<br/>Lambda: reconcile]
  RE --> MR[MarkReady<br/>DynamoDB]
  MR --> GJ[Warehouse<br/>Glue Python shell job]
  GJ -- "COPY, one transaction<br/>IAM token, TLS" --> AU[(Aurora PostgreSQL<br/>Serverless, scales to 0)]
  L -- "IAM token" --> AU
  L -- "status, timeline, logs" --> SF
  L -- "user SQL via STS session policy" --> ATH[(Athena<br/>user workgroup)]
```

**Stack:** S3, EventBridge, Step Functions, Lambda (Python 3.12, arm64), Athena, Apache Iceberg, Glue Data Catalog, Glue Python shell, Aurora PostgreSQL Serverless v2, DynamoDB, Cognito, API Gateway HTTP API, CloudFront, CloudWatch, SNS, SQS. Infrastructure is Terraform; the portal is a Next.js static export. Region `eu-north-1`.

## What happens to a file

| Stage | Where | What it does |
|---|---|---|
| Upload | Browser → S3 | The API signs a presigned POST for `raw/{cognito-sub}/{job}/source.csv`. S3 enforces the size, and the key never contains user text. |
| Claim | Step Functions → DynamoDB | A conditional write lets only one execution per upload proceed, because EventBridge delivers at least once. |
| Standardize | Lambda | Detects encoding (BOM, UTF-8, cp1252) and delimiter, cleans headers into safe SQL identifiers, quarantines rows with the wrong field count, infers column types, and generates the SQL. |
| Curate | Lambda → Athena | The upload becomes a new **version** (Iceberg snapshot) of the table named after the file: CTAS the first time, then `DELETE` + `INSERT`, plus a diff against the previous version. `TRY_CAST` turns a bad cell into NULL. Columns may be added or widened (bigint → double), never narrowed. |
| Profile | Lambda → Athena | One pass computes nulls, failed casts, distinct counts and min/max for every column of the new version. |
| Report | Lambda | Writes `quality.json` and reconciles the counts: Python's count = Athena's count = the version's count, and good + quarantined = input. A mismatch fails the run. |
| Warehouse | Glue → Aurora | A Glue Python shell job (1/16 DPU) reads that exact snapshot through Athena and `COPY`s it into Aurora. It drops, recreates and fills the table in **one transaction**, so readers never see a half-loaded table, and it rolls back unless the row count matches. |
| Query | Athena | Users run SQL under temporary credentials that can only read their own database. |

## Design decisions

- **Tenant isolation is enforced by IAM, not by application code.** Each query assumes the `droplake-query` role with an STS session policy scoped to that user's Glue database and S3 prefixes. If user B writes SQL against user A's table, Athena returns `Insufficient permissions`; [`tests/smoke.py`](tests/smoke.py) proves it against the live stack. The session credentials can't change any table either: no Glue writes, no writes to curated data.
- **Heavy work goes to managed engines.** Athena does type conversion, versioning and profiling; Glue does the warehouse load. The Lambdas only orchestrate. Curate polls Athena itself every 0.25–2 s instead of using Step Functions' `.sync` integration (which polls about once a minute): a run went from ~121 s to ~7 s.
- **Every upload is a version.** Re-uploading `sales.csv` adds a snapshot to the `sales` Iceberg table. `VACUUM` expires snapshots after 30 days.
- **Lake and warehouse, each for what it's good at.** The lake (S3 + Iceberg + Athena) keeps every version and costs nothing at rest. The warehouse holds the latest version as an ordinary Postgres table for apps that want one. It pauses at 0 ACU after 5 idle minutes and wakes on the next connection in about 15 s, which the portal shows.
- **No database passwords anywhere.** Aurora runs in "express configuration": AWS-managed connectivity (no VPC, so no NAT gateway bill) and IAM-only authentication. The Glue job and the API sign 15-minute tokens with their own IAM roles (`rds-db:connect`) and connect over TLS with pg8000, a pure-Python driver shipped as a Lambda layer.
- **Failures stay recoverable.** The state machine has no catch-all, so a failed run can be **redriven** from the failed step with earlier work kept. **Replay** restarts from the raw upload. Events EventBridge couldn't deliver go to an SQS dead-letter queue, and a CloudWatch alarm emails when it isn't empty.
- **Data quality is a pipeline stage**, not an afterthought: quarantine, profiling, a quality score and reconciliation.
- **Cost guardrails:** 100 MB scan cap per user query and 1 GB per pipeline query; S3 lifecycle rules (raw and staged data kept 7 days, quarantine and reports 30; Iceberg files are managed by `VACUUM`, because lifecycle expiry would corrupt the table); Aurora 0–4 ACU with auto-pause; Glue at 1/16 DPU; 14-day log retention; DynamoDB provisioned at 5/5 (always free); 25 uploads per user per day; an optional $1 budget alert.

## Security

| Control | How |
|---|---|
| Authentication | In-app sign-in, sign-up, email confirmation and password reset pages that call the Cognito user pool API directly: the password goes from the browser to Cognito over TLS and never touches DropLake's own API. Public client with no secret. Tokens live in `sessionStorage`, the access token lasts 1 hour, and sign-out revokes the refresh token. Messages never reveal whether an email has an account. |
| Authorization | Every API route takes the user from the verified JWT `sub`, never from the request body or path. Job lookups are keyed by user, so another user's job id returns 404. |
| Query isolation | Per-request STS session policy (see above). |
| Warehouse isolation | One Postgres schema per user. Users never send warehouse SQL; the API only names the caller's schema, with validated and quoted identifiers. |
| SQL injection | Generated SQL uses identifiers cleaned to `[a-z_][a-z0-9_]*` and quoted; values are escaped, never concatenated raw. |
| Storage | Block Public Access on every bucket, a deny-non-TLS bucket policy, the site served only through CloudFront Origin Access Control. |
| Browser | HSTS, CSP, `X-Frame-Options: DENY`, `nosniff`, strict referrer policy, set at CloudFront. |
| Abuse and cost | API throttling, a 25-uploads-per-day limit per user (atomic DynamoDB counter), per-query scan caps. |
| Least privilege | One IAM role per function, each scoped to the exact resources it touches. |
| CI/CD | GitHub OIDC, no stored AWS keys. Only `main` of this repository, matched by its immutable owner and repo IDs, can assume the deploy role. Third-party build steps run *before* the job receives AWS credentials, `npm ci` runs with `--ignore-scripts`, and every action is pinned to a commit SHA. |

The project was reviewed with Cloudflare's [security-audit skill](https://github.com/cloudflare/security-audit-skill) before publishing; the findings (CI credential exposure to build steps, no per-user upload limit, a development origin left in the production sign-in config) were fixed.

To report a vulnerability, please open a private [security advisory](https://github.com/ashutoshg-2005/droplake/security/advisories/new) rather than a public issue.

## Testing

```powershell
.venv\Scripts\python -m pytest tests   # unit tests: CSV parsing, type inference, SQL generation, API helpers; no AWS needed
python tests/smoke.py                   # end-to-end against the deployed stack, as two throwaway users
```

The smoke test uploads the sample files and checks every promise the product makes, then deletes what it created:

```
PASS messy_students reaches READY
PASS messy_students reconciles, 2 rows quarantined  (total=24 curated=22 q=2 score=90.7)
PASS clean_sales reaches READY with 20 rows
PASS binary upload FAILS with a readable error  (BadFileError)
PASS timeline lists every stage
PASS Glue loads version 1 into Aurora  (19 s at 1/16 DPU)
PASS owner can query own table
PASS other user is denied by IAM  (Insufficient permissions to execute the query ...)
PASS same file name becomes version 2 of the same table
PASS diff: 1 row added, 2 removed, column 'channel' added
PASS time travel: version 1 has 20 rows, current has 19
PASS the portal's changed-rows query runs (same SQL as the job page)
PASS ticket itemises the run, DDL free  ($0.000534 in 13 lines)
PASS warehouse holds version 2: 19 rows, same snapshot
PASS warehouse preview has the new column
PASS warehouse shows each user only their own schema
PASS table detail reads Iceberg metadata: 2 versions
PASS lake lists every zone
PASS download link refused for another user's file  (403)
PASS rejected rows: messy_students has 2
PASS monitoring lists own loads, no system view
PASS cost: own fares for 2 runs, nobody else's
PASS health shows only the caller's own runs
PASS deleting every version drops the tables
```

[`samples/`](samples) has a clean file, a deliberately messy one, and [`rejects_demo.csv`](samples/rejects_demo.csv), which quarantines 4 of its 14 rows, to try in the portal.

## Cost

Every job page prints an itemised fare measured from that run and priced at eu-north-1 list prices before the free tier. The Cost page adds your fares up by day and service.

| Service | Use | At demo scale |
|---|---|---|
| Lambda, DynamoDB (5/5), Cognito (<10k MAU), CloudFront, SNS, SQS, EventBridge, Glue Data Catalog | always-free tier | $0 |
| Step Functions | 9 transitions per job, 4,000 free a month | $0 for ~440 jobs |
| Athena | $5/TB, 10 MB minimum per query | ~$0.0002 per job |
| Glue Python shell | $0.44/DPU-hour × 1/16 DPU, 1-minute minimum | ~$0.0005 per job |
| Aurora Serverless | $0.14/ACU-hour while awake, $0 paused; storage $0.11/GB-month | ≤ $0.006 per load (5 min awake) |
| S3, HTTP API, Logs Insights | pennies | < $0.50 a month |

## Getting started

**Prerequisites:** an AWS account, AWS CLI v2 signed in (`aws login`), Terraform ≥ 1.10, Python 3.12+, Node 22.

```powershell
# 1. One time: the Terraform state bucket and the GitHub OIDC deploy role
terraform -chdir=infra/bootstrap init
$sub = gh api repos/<owner>/<repo>/actions/oidc/customization/sub --jq .sub_claim_prefix
terraform -chdir=infra/bootstrap apply "-var=github_subject=$sub"
"bucket = `"$(terraform -chdir=infra/bootstrap output -raw state_bucket)`"" | Set-Content infra/backend.hcl

# 2. The stack (the Postgres driver is packaged first, for the Lambda layer and the Glue job)
pip install --no-deps -r requirements-pg.txt -t infra/.build/pg/python
terraform -chdir=infra init "-backend-config=backend.hcl"
terraform -chdir=infra apply

# 3. The portal
cd web; npm ci --ignore-scripts; npm run build
aws s3 sync out "s3://$(terraform -chdir=../infra output -raw site_bucket)" --delete --exclude config.json
```

Set `-var alert_email=you@example.com` on the apply to get failure alarms and the $1 budget alert by email.

The Aurora cluster is created by one `aws rds create-db-cluster --with-express-configuration` call inside Terraform, because the AWS provider has no argument for express configuration yet.

### Local development

The live API and upload bucket only accept browser requests from the CloudFront domain. To run the portal with `npm run dev`, allow your local origin and copy the runtime config:

```powershell
terraform -chdir=infra apply -var local_origin=http://localhost:3000
terraform -chdir=infra output -json portal_config > web/public/config.json
cd web; npm run dev
```

Apply again without the variable when you're done (the next CI deploy also does this), so production CORS doesn't keep the localhost origin.

## CI/CD

[`.github/workflows/ci.yml`](.github/workflows/ci.yml):

- **Every pull request** (including forks): unit tests, `terraform fmt` and `validate`, and the web build. No AWS access.
- **Every push to `main`:** the same checks, then deploy. The job builds first, then assumes the deploy role through OIDC, runs `terraform apply`, syncs the site to S3 and invalidates CloudFront.

Repository variables: `AWS_DEPLOY_ROLE_ARN` and `TF_STATE_BUCKET` (outputs of step 1), and optionally `ALERT_EMAIL`.

## Project structure

```
infra/            Terraform: storage, pipeline (EventBridge, Step Functions, Lambdas, alarms),
                  warehouse (Aurora, Glue job), api (Cognito, HTTP API, DynamoDB, query role), site (S3 + CloudFront)
infra/bootstrap/  state bucket and GitHub OIDC deploy role
src/              csvcore.py (pure logic, unit-tested), standardize.py, curate.py, report.py, api.py
glue/             warehouse_load.py, the Glue Python shell job
web/              Next.js static export: upload & jobs, job timeline/report/fare, lineage, SQL console with
                  time travel, table detail, lake browser, rejected rows, warehouse, health, monitoring, cost
tests/            unit tests and the live smoke test
samples/          a clean CSV, a deliberately messy one, and one with rows to quarantine
docs/             the demo video
```

## Limitations and next steps

- **One page of results:** job lists read one DynamoDB page (1 MB, thousands of jobs) and the lake browser shows the first 1,000 objects per zone.
- **Warehouse copy is latest-only:** deleting only the newest version of a table leaves that version in Aurora until the next load.
- **Aurora storage isn't encrypted at rest**, a limit of the express configuration on this account's plan.
- **Ideas:** plain-English questions turned into SQL with Bedrock (under the same isolated role), WebSocket push instead of polling, and partitioning for large tables.
