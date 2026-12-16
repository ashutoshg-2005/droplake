# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Two audiences, served equally (confirmed by the owner):

- **Evaluators**: recruiters, interviewers and engineers who open the public URL to judge a student's AWS project, often in under a minute and often on a phone. Their job is to understand what it does, how it works and whether it is real.
- **Uploaders**: signed-in people (students, analysts, anyone with a spreadsheet) who drop a CSV, watch it become a table, check its quality and query it with SQL.

Every signed-in user sees only their own data: jobs, tables, health, warehouse loads and costs. There is no admin role in the app; the operator uses CloudWatch and its alarm emails.

## Product Purpose

DropLake turns a CSV from a browser upload into a typed, quality-checked, versioned Iceberg table on serverless AWS (re-uploading the same file name adds a version you can time-travel to), then loads the latest version into an Aurora PostgreSQL warehouse, and shows every stage while it runs, so nobody has to open the AWS console. Success: a messy file goes in, the person sees what was fixed, what was quarantined and why, and gets a table they can query in seconds.

## Positioning

The pipeline is observable and honest: each run shows its real Step Functions timeline, retries, logs, row-count reconciliation (input = curated + quarantined) and its Athena cost. Tenant isolation is enforced by IAM session policies, not app code, and failed runs can be redriven from the failed step.

## Operating Context

- Public landing (signed out) at the CloudFront URL; app pages after sign-in on the in-app gate at /auth/ (sign in, sign up, confirm email, reset password), which calls the Cognito user pool API directly.
- App surfaces: upload + jobs list; job detail (live timeline, version and changes, quality report, quarantined rows, fare ticket, generated SQL, logs, warehouse status, redrive/replay/delete); lineage; SQL console with version picks; table detail (Iceberg snapshots); lake browser; rejected rows; warehouse (Aurora tables, preview, wake-up state); health; monitoring; cost.
- Polling every 2 s while a job runs. Measured run (messy_students.csv): Parse 0 s, Claim 0.09 s, Standardize 0.64 s, Curate 2.73 s, Profile 2.46 s, Report 0.64 s, MarkReady 0.12 s (6.6 s to READY), then the Glue warehouse load (about a minute, longer if Aurora is waking from its pause).

## Capabilities and Constraints

- Next.js static export on S3 + CloudFront; no server runtime, all data from the HTTP API in the browser. Runtime config from `/config.json`.
- CSP: scripts and styles from self plus inline; connections only to the API, Cognito and S3 in eu-north-1; no third-party fonts, images or scripts at runtime.
- Uploads up to 100 MB; Athena user queries capped at 100 MB scanned.
- Terminology: job, upload, version, snapshot, quarantine, curated table, warehouse, fare, quality score, reconcile, redrive, replay, stage names Parse, Claim, Standardize, Curate, Profile, Report, MarkReady, Warehouse, MarkLoaded.
- Aurora pauses at 0 ACU after 5 idle minutes; the first warehouse read after a pause waits ~15 s, and the UI says so.

## Brand Commitments

Name "DropLake". No logo or brand assets exist yet.

## Evidence on Hand

- Live smoke-test results (README.md): messy_students.csv 24 rows in, 22 curated, 2 quarantined, quality 90.7%; clean_sales.csv 20 rows; cross-user query denied by IAM; binary file fails with BadFileError; redrive resumed at Curate.
- Cost table and architecture diagram in README.md. Sample files in `samples/`.
- No users, testimonials, usage numbers or screenshots yet: do not invent any.

## Product Principles

1. Show the machinery: every claim about the pipeline is visible in the UI (timeline, counts, cost, SQL).
2. Truth over polish: numbers come from the live system, never placeholders.
3. Messy input is the normal case: quarantine and type failures are explained, not hidden.
4. Fast to judge, fast to use: an evaluator understands it in one screen; an uploader gets a table in one drop.

## Accessibility & Inclusion

Keyboard and screen-reader usable, visible focus, reduced-motion respected, readable on phones (evaluators often open links on mobile).
