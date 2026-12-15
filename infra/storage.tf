# One private data bucket, laid out by prefix:
#   raw/{user}/{job}/source.csv        browser upload (presigned POST)
#   staged/{user}/{job}/data.txt       canonical ^A-delimited copy read by Athena
#   quarantine/{user}/{job}/rows.csv   rows with the wrong number of fields
#   curated/{user}/datasets/{name}/    one Iceberg table per dataset; each upload is a snapshot (VACUUM keeps 30 days)
#   reports/{user}/{job}/quality.json  data-quality report
#   athena-results/{pipeline|users/{user}}/
resource "aws_s3_bucket" "data" {
  bucket        = local.bucket
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "data" {
  bucket                  = aws_s3_bucket.data.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_notification" "data" {
  bucket      = aws_s3_bucket.data.id
  eventbridge = true # every object event goes to the default bus; the rule filters to raw/
}

resource "aws_s3_bucket_cors_configuration" "data" {
  bucket = aws_s3_bucket.data.id
  cors_rule {
    allowed_methods = ["POST"]
    allowed_origins = local.origins
    allowed_headers = ["*"]
    max_age_seconds = 3000
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "data" {
  bucket = aws_s3_bucket.data.id
  dynamic "rule" {
    for_each = { raw = 7, staged = 7, quarantine = 30, reports = 30, athena-results = 7 } # not curated/: expiring files under an Iceberg table corrupts it
    content {
      id     = rule.key
      status = "Enabled"
      filter { prefix = "${rule.key}/" }
      expiration { days = rule.value }
    }
  }
  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"
    filter {}
    abort_incomplete_multipart_upload { days_after_initiation = 1 }
  }
}

data "aws_iam_policy_document" "data_bucket" {
  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.data.arn, "${aws_s3_bucket.data.arn}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "data" {
  bucket     = aws_s3_bucket.data.id
  policy     = data.aws_iam_policy_document.data_bucket.json
  depends_on = [aws_s3_bucket_public_access_block.data]
}

resource "aws_athena_workgroup" "pipeline" {
  name          = "droplake-pipeline"
  force_destroy = true
  configuration {
    enforce_workgroup_configuration    = false # Athena rejects CTAS external_location in enforcing workgroups
    publish_cloudwatch_metrics_enabled = true
    bytes_scanned_cutoff_per_query     = 1073741824 # 1 GB; uploads are capped at 100 MB
    result_configuration {
      output_location = "s3://${aws_s3_bucket.data.id}/athena-results/pipeline/"
    }
  }
}

resource "aws_athena_workgroup" "users" {
  name          = "droplake-users"
  force_destroy = true
  configuration {
    enforce_workgroup_configuration    = false # the API sets a per-user result prefix on each query
    publish_cloudwatch_metrics_enabled = true
    bytes_scanned_cutoff_per_query     = 104857600 # 100 MB per user query: the cost guardrail
  }
}
