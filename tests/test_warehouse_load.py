import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "glue"))
pytest.importorskip("pg8000")
import warehouse_load as wl  # noqa: E402


def test_load_sql_quotes_names_and_types_every_column():
    before, copy, count = wl.load_sql("dl_abc", "sales", [("order_id", "string"), ("units", "bigint"), ("at", "timestamp")])
    assert before == ['CREATE SCHEMA IF NOT EXISTS "dl_abc"', 'DROP TABLE IF EXISTS "dl_abc"."sales"',
                      'CREATE TABLE "dl_abc"."sales" ("order_id" text, "units" bigint, "at" timestamp)']
    assert copy == 'COPY "dl_abc"."sales" FROM STDIN WITH (FORMAT csv, HEADER true)'
    assert count == 'SELECT count(*) FROM "dl_abc"."sales"'
    with pytest.raises(ValueError):
        wl.load_sql("dl_abc", 'x"; drop table y; --', [])


def test_args_parse():
    assert wl.args(["x.py", "--db", "dl_a", "--rows", "20"]) == {"db": "dl_a", "rows": "20"}
