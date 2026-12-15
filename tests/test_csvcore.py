import csv
import io
import pathlib
import sys

import pytest

sys.path.insert(0, str(pathlib.Path(__file__).parents[1] / "src"))
from csvcore import (BadFileError, PRICES, build_report, clean_headers, dataset_name, db_name,  # noqa: E402
                     detect_encoding, infer_type, profile_sql, q, reconcile, sniff_delimiter, ticket, version_sql)

SAMPLES = pathlib.Path(__file__).parents[1] / "samples"


def test_encoding():
    assert detect_encoding(b"\xef\xbb\xbfa,b\n1,2") == "utf-8-sig"
    assert detect_encoding("naïve,ok\n".encode()) == "utf-8"
    assert detect_encoding("café,x\n".encode("latin-1")) == "cp1252"
    assert detect_encoding("ok,é".encode()[:-1]) == "utf-8"  # sample cut mid-character
    with pytest.raises(BadFileError):
        detect_encoding(b"PK\x03\x04\x00\x00binary")
    with pytest.raises(BadFileError):
        detect_encoding(b"   \n")


@pytest.mark.parametrize("delim", [",", ";", "|", "\t"])
def test_delimiter(delim):
    text = "\n".join(delim.join(r) for r in [["a", "b", "c"], ["1", "2", "3"], ["4", "5", "6"]])
    assert sniff_delimiter(text) == delim


def test_headers():
    assert clean_headers(["Student ID", "Name", "name", "", "2024 Marks", "select", "Hostel?"]) == \
        ["student_id", "name", "name_2", "col_4", "c_2024_marks", "select", "hostel"]
    with pytest.raises(BadFileError):
        clean_headers([f"c{i}" for i in range(101)])


def test_types():
    assert infer_type(["1", "2", "-3", "NA", ""]) == {"type": "bigint"}
    assert infer_type(["1,234", "56", "7"]) == {"type": "bigint"}
    assert infer_type(["1.5", "2", "3e2"]) == {"type": "double"}
    assert infer_type(["yes", "No", "Y", "n"]) == {"type": "boolean"}
    assert infer_type(["001", "002", "010"]) == {"type": "string"}  # leading zeros kept
    assert infer_type(["1,5", "2,5"]) == {"type": "string"}  # decimal comma is not a thousands separator
    assert infer_type(["", "NA"]) == {"type": "string"}
    assert infer_type(["2026-11-02 10:15:00", "2026-11-03 09:40:00"])["type"] == "timestamp"
    dd = infer_type(["14/03/2004", "02/11/2003"])
    assert dd == {"type": "date", "format": "%d/%m/%Y", "ambiguous": False}
    amb = infer_type(["01/02/2004", "03/04/2004"])  # could be either; day-first wins, flagged
    assert amb["format"] == "%d/%m/%Y" and amb["ambiguous"]
    assert infer_type(["10"] * 19 + ["abc"]) == {"type": "bigint"}  # 95% rule; abc becomes a counted bad cell
    assert infer_type(["10"] * 18 + ["abc", "def"]) == {"type": "string"}


def test_sql_is_injection_safe():
    with pytest.raises(ValueError):
        q('x" ; DROP TABLE y; --')
    cols = [{"name": "o'brien", "type": "string"}]
    with pytest.raises(ValueError):
        version_sql("dl_u", "stg_1", "t", cols, [], [])
    assert db_name("3f2a-9B") == "dl_3f2a9b"
    assert dataset_name("My Sales (2024).CSV") == "my_sales_2024"
    assert dataset_name("stg_trick.csv") == "d_stg_trick"  # stg_ names are staging tables


def test_sql_shape():
    cols = [{"name": "dob", "type": "date", "format": "%d/%m/%Y"}, {"name": "marks", "type": "double"},
            {"name": "at", "type": "timestamp", "format": "%Y-%m-%d %H:%i:%s"}]
    sql = version_sql("dl_u", "stg_j", "grades", cols, added=["at"], common=["dob", "marks"])
    assert "table_type = 'ICEBERG'" in sql["create"] and "location = '__LOCATION__'" in sql["create"]
    assert "date_parse(\"dob\", '%d/%m/%Y')" in sql["create"] and "AS timestamp(6)" in sql["create"]
    assert sql["add_columns"] == "ALTER TABLE `dl_u`.`grades` ADD COLUMNS (`at` timestamp)"
    assert sql["insert"].startswith('INSERT INTO "dl_u"."grades" ("dob", "marks", "at") SELECT')
    assert sql["diff"].count("FOR VERSION AS OF __NEW__") == 2 and '"at"' not in sql["diff"]  # only shared columns
    prof = profile_sql("dl_u", "stg_j", "grades", cols)
    assert '"n1"' in prof and "FOR VERSION AS OF __SNAPSHOT__" in prof


def test_messy_sample_end_to_end_shape():
    """Mirror standardize.py's loop on the real messy sample (without S3)."""
    raw = (SAMPLES / "messy_students.csv").read_bytes()
    enc = detect_encoding(raw)
    reader = csv.reader(io.StringIO(raw.decode(enc), newline=""), delimiter=sniff_delimiter(raw.decode(enc)))
    header = next(reader)
    names = clean_headers(header)
    rows = [r for r in reader if any(c.strip() for c in r)]
    good = [r for r in rows if len(r) == len(names)]
    assert names == ["student_id", "name", "name_2", "date_of_birth", "marks", "fees_paid", "hostel", "city", "col_9"]
    assert len(rows) - len(good) == 2  # the two broken rows get quarantined
    types = {n: infer_type([r[i] for r in good])["type"] for i, n in enumerate(names)}
    assert types == {"student_id": "string", "name": "string", "name_2": "string", "date_of_birth": "date",
                     "marks": "double", "fees_paid": "bigint", "hostel": "boolean", "city": "string",
                     "col_9": "string"}


def test_report_reconciliation():
    std = {"db": "dl_u", "table": "t", "encoding": "utf-8", "delimiter": ",", "rows_total": 10, "rows_good": 8,
           "rows_quarantined": 2, "blank_lines": 1, "quarantine_sample": []}
    cur = {"columns": [{"name": "a", "type": "bigint"}], "sql": [], "snapshot": "2", "previous": "1", "added": [],
           "missing": [], "widened": [], "diff": {"rows_added": 1, "rows_removed": 0},
           "athena": [{"what": "insert", "bytes": 5_000_000}, {"what": "profile", "bytes": 20_000_000}]}
    stats = {"rows": "8", "curated_rows": "8", "n0": "1", "b0": "2", "d0": "5", "lo0": "1", "hi0": "9"}
    rep = build_report(std, cur, stats)
    assert rep["reconciled"] and rep["bad_cells"] == 2 and rep["quality_score"] == 60.0
    assert rep["athena_cost_usd"] == round((10 * 2**20 + 20_000_000) / 1e12 * 5, 6)
    assert rep["version"]["previous"] == "1"
    assert not build_report(std, cur, {**stats, "curated_rows": "7"})["reconciled"]


def test_schema_may_widen_but_never_narrow():
    new = [{"name": "id", "type": "bigint"}, {"name": "price", "type": "bigint"}, {"name": "note", "type": "bigint"},
           {"name": "extra", "type": "date", "format": "%Y-%m-%d"}]
    cols, added, missing, widened = reconcile({"id": "bigint", "price": "double", "note": "string", "gone": "date"}, new)
    assert [c["type"] for c in cols] == ["bigint", "double", "string", "date"]
    assert (added, missing, widened) == (["extra"], ["gone"], ["price", "note"])
    assert reconcile({}, new)[1] == []  # first version: nothing is "added"
    with pytest.raises(BadFileError, match="price was bigint, this file has double"):
        reconcile({"price": "bigint"}, [{"name": "price", "type": "double"}])


def test_ticket_prices_measured_usage():
    usage = {"lambdas": [{"fn": "standardize", "ms": 1000, "mb": 1024, "calls": {"s3.PutObject": 2, "s3.GetObject": 1,
                                                                                    "glue.CreateTable": 1}},
                         {"fn": "report", "ms": 500, "mb": 256, "calls": {"s3.DeleteObject": 1, "glue.DeleteTable": 1}}],
             "athena": [{"what": "create", "bytes": 1000, "type": "DML"}, {"what": "add columns", "bytes": 0, "type": "DDL"}]}
    t = ticket(usage, transitions=7)
    by = {l["item"]: l["usd"] for l in t["lines"]}
    p = PRICES
    assert by["Step Functions"] == 7 * p["sfn_transition"]
    assert by["Lambda standardize"] == pytest.approx(1.0 * p["lambda_gb_s"] + p["lambda_request"])
    assert by["Lambda report"] == pytest.approx(0.125 * p["lambda_gb_s"] + p["lambda_request"])
    assert by["Athena create"] == pytest.approx(10 * 2**20 / 1e12 * 5)  # 10 MB minimum
    assert by["Athena add columns"] == 0  # DDL is free
    assert by["S3 requests"] == pytest.approx(2 * p["s3_tier1"] + 1 * p["s3_tier2"])  # deletes are free
    assert by["Glue Data Catalog"] == pytest.approx(2 * p["glue_request"])
    assert t["totalUsd"] == pytest.approx(sum(by.values()))


def test_ticket_adds_the_warehouse_load():
    usage = {"lambdas": [], "athena": []}
    by = {l["item"]: l["usd"] for l in ticket(usage, 9, {"seconds": 42, "dpu": 0.0625})["lines"]}
    assert by["Glue warehouse load"] == pytest.approx(60 / 3600 * 0.0625 * 0.44)  # 1-minute minimum
    assert by["Aurora Serverless v2"] == pytest.approx(300 / 3600 * 0.5 * 0.14)
    assert "Glue warehouse load" not in {l["item"] for l in ticket(usage, 9, {"status": "LOADING"})["lines"]}
