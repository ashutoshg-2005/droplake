"""Step 1: raw upload → canonical UTF-8 ^A-delimited file + inferred schema, behind an all-string staging table."""
import csv

import boto3

from csvcore import (BadFileError, FIELD_DELIM, SAMPLE_ROWS, Meter, clean_headers, clean_value, dataset_name, db_name,
                     detect_encoding, infer_type, log, sniff_delimiter)

s3 = boto3.client("s3")
glue = boto3.client("glue")
meter = Meter(s3, glue)
MAX_BYTES = 100 * 1024 * 1024
csv.field_size_limit(10 * 1024 * 1024)


def handler(event, ctx):
    meter.start()
    bucket, key, user, job = event["bucket"], event["key"], event["user"], event["job"]
    filename = event.get("filename") or "dataset.csv"
    size = s3.head_object(Bucket=bucket, Key=key)["ContentLength"]
    if size > MAX_BYTES:
        raise BadFileError(f"File is {size // 2**20} MB; the limit is 100 MB.")
    log(job, "standardize.start", key=key, bytes=size)

    raw_path, staged_path, q_path = "/tmp/raw", "/tmp/staged.txt", "/tmp/quarantine.csv"
    s3.download_file(bucket, key, raw_path)
    with open(raw_path, "rb") as f:
        head = f.read(65536)
    encoding = detect_encoding(head)
    delimiter = sniff_delimiter(head.decode(encoding, errors="replace"))

    good = quarantined = blank = 0
    sample, q_sample = [], []
    with open(raw_path, encoding=encoding, errors="replace", newline="") as src, \
            open(staged_path, "w", encoding="utf-8", newline="\n") as out, \
            open(q_path, "w", encoding="utf-8", newline="") as qf:
        reader, qw = csv.reader(src, delimiter=delimiter), csv.writer(qf)
        qw.writerow(["line", "reason", "raw"])
        try:
            header = next((r for r in reader if any(c.strip() for c in r)), None)
            if header is None:
                raise BadFileError("File has no header row.")
            names = clean_headers(header)
            for row in reader:
                if not any(c.strip() for c in row):
                    blank += 1
                elif len(row) != len(names):
                    quarantined += 1
                    rec = [reader.line_num, f"expected {len(names)} fields, got {len(row)}", delimiter.join(row)[:500]]
                    qw.writerow(rec)
                    if len(q_sample) < 20:
                        q_sample.append(rec)
                else:
                    good += 1
                    out.write(FIELD_DELIM.join(clean_value(c) for c in row) + "\n")
                    if len(sample) < SAMPLE_ROWS:
                        sample.append(row)
        except csv.Error as e:
            raise BadFileError(f"Unreadable CSV near line {reader.line_num}: {e}") from e
    if good == 0:
        raise BadFileError("No valid data rows after the header.")

    columns = [{"name": n, "source": h.strip(), **infer_type([r[i] for r in sample])}
               for i, (n, h) in enumerate(zip(names, header))]
    db, table, staging = db_name(user), dataset_name(filename), f"stg_{job}"

    s3.upload_file(staged_path, bucket, f"staged/{user}/{job}/data.txt")
    s3.upload_file(q_path, bucket, f"quarantine/{user}/{job}/rows.csv")
    _prepare_glue(db, staging, columns, f"s3://{bucket}/staged/{user}/{job}/")

    log(job, "standardize.done", rows=good, quarantined=quarantined, encoding=encoding, delimiter=delimiter)
    return {
        "rows_total": good + quarantined, "rows_good": good, "rows_quarantined": quarantined, "blank_lines": blank,
        "encoding": encoding, "delimiter": delimiter, "db": db, "table": table, "staging_table": staging,
        "columns": columns, "quarantine_sample": q_sample, "usage": meter.usage("standardize", ctx),
    }


def _prepare_glue(db, staging, columns, location):
    """Idempotent: safe on replay. Staging table reads the canonical file as all-string columns.
    The dataset's own table is left alone: it holds every earlier version."""
    try:
        glue.create_database(DatabaseInput={"Name": db})
    except glue.exceptions.AlreadyExistsException:
        pass
    try:
        glue.delete_table(DatabaseName=db, Name=staging)
    except glue.exceptions.EntityNotFoundException:
        pass
    glue.create_table(DatabaseName=db, TableInput={
        "Name": staging,
        "TableType": "EXTERNAL_TABLE",
        "StorageDescriptor": {
            "Columns": [{"Name": c["name"], "Type": "string"} for c in columns],
            "Location": location,
            "InputFormat": "org.apache.hadoop.mapred.TextInputFormat",
            "OutputFormat": "org.apache.hadoop.hive.ql.io.HiveIgnoreKeyTextOutputFormat",
            "SerdeInfo": {
                "SerializationLibrary": "org.apache.hadoop.hive.serde2.lazy.LazySimpleSerDe",
                "Parameters": {"field.delim": FIELD_DELIM, "serialization.format": FIELD_DELIM},
            },
        },
    })
