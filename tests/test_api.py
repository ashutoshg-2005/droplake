import json
import os
import sys

import pytest

os.environ.update(AWS_ACCESS_KEY_ID="unit-test", AWS_SECRET_ACCESS_KEY="unit-test",  # never reach real AWS
                  AWS_REGION="eu-north-1",BUCKET="droplake-data-abc123", USERS_WORKGROUP="droplake-users",
                  QUERY_ROLE_ARN="arn:aws:iam::123456789012:role/droplake-query")
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))
import api  # noqa: E402

SUB = "d4582408-a0a1-7055-7e0c-8d38297b202a"


def test_session_policy_is_scoped_to_one_user_and_fits_sts_limit():
    raw = api.session_policy(SUB)
    assert len(raw) < 2048  # STS rejects larger inline session policies
    resources = json.dumps([s["Resource"] for s in json.loads(raw)["Statement"]])
    assert "dl_d4582408a0a170557e0c8d38297b202a" in resources
    for wide in ('curated/*"', 'users/*"', "database/dl_*", "table/dl_*"):
        assert wide not in resources


def test_job_ids_are_validated_before_use():
    with pytest.raises(api.HttpError):
        api.get_job(SUB, "../../etc")


def test_old_jobs_keep_their_own_table_new_ones_share_a_dataset():
    job = "36c752dcb8a94fd58b90897232d5857c"
    assert api.dataset_of({"sk": job, "tableName": "clean_sales_36c752", "filename": "clean_sales.csv"}) is None
    assert api.dataset_of({"sk": job, "tableName": "clean_sales", "filename": "clean_sales.csv"}) == "clean_sales"
    assert api.dataset_of({"sk": job, "filename": "Clean Sales.csv"}) == "clean_sales"  # failed before MarkReady


def test_versions_are_numbered_oldest_first_and_skip_unfinished_runs():
    items = [{"sk": "b", "status": "READY", "snapshotId": "22", "tableName": "t", "finishedAt": "2026-12-15T10:05"},
             {"sk": "a", "status": "READY", "snapshotId": "11", "tableName": "t", "finishedAt": "2026-12-15T10:00"},
             {"sk": "c", "status": "FAILED", "tableName": "t"},
             {"sk": "d", "status": "READY", "tableName": "old_d00000"}]  # pre-versioning: no snapshot
    assert [v["snapshot"] for v in api.versions_by_table(items)["t"]] == ["11", "22"]
    assert "old_d00000" not in api.versions_by_table(items)


def test_uploads_stop_at_the_daily_limit(monkeypatch):
    counts = {}

    class Jobs:  # mimics the conditional ADD in take_upload_slot
        def update_item(self, Key, ExpressionAttributeValues, **_):
            k = (Key["pk"], Key["sk"])
            if counts.get(k, 0) >= ExpressionAttributeValues[":max"]:
                raise api.ClientError({"Error": {"Code": "ConditionalCheckFailedException"}}, "UpdateItem")
            counts[k] = counts.get(k, 0) + 1

    monkeypatch.setattr(api, "jobs", Jobs())
    for _ in range(api.UPLOADS_PER_DAY):
        api.take_upload_slot(SUB)
    with pytest.raises(api.HttpError) as e:
        api.take_upload_slot(SUB)
    assert e.value.status == 429
    assert all(pk == f"quota#{SUB}" for pk, _ in counts)  # never in the user's own job partition
