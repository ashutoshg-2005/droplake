# S3 "Object Created" (raw/) -> EventBridge rule (retries + DLQ) -> Step Functions -> 3 Lambdas (+ Athena/Iceberg) + DynamoDB
# -> Glue job into the Aurora warehouse (warehouse.tf)

data "archive_file" "src" {
  type        = "zip"
  source_dir  = "${path.module}/../src"
  output_path = "${path.module}/.build/src.zip"
  excludes    = ["__pycache__"]
}

locals {
  bucket_arn = aws_s3_bucket.data.arn
  functions = { # the api function lives in api.tf: it needs the state machine ARN, which needs these
    standardize = { handler = "standardize.handler", timeout = 300, memory = 1024, tmp = 1024, role = aws_iam_role.standardize.arn }
    curate      = { handler = "curate.handler", timeout = 300, memory = 256, tmp = 512, role = aws_iam_role.curate.arn }
    report      = { handler = "report.handler", timeout = 60, memory = 256, tmp = 512, role = aws_iam_role.report.arn }
  }
}

resource "aws_cloudwatch_log_group" "fn" {
  for_each          = toset(["standardize", "curate", "report", "api"])
  name              = "/aws/lambda/droplake-${each.key}"
  retention_in_days = 14
}

resource "aws_lambda_function" "fn" {
  for_each         = local.functions
  function_name    = "droplake-${each.key}"
  role             = each.value.role
  handler          = each.value.handler
  runtime          = "python3.12"
  architectures    = ["arm64"]
  filename         = data.archive_file.src.output_path
  source_code_hash = data.archive_file.src.output_base64sha256
  timeout          = each.value.timeout
  memory_size      = each.value.memory
  ephemeral_storage { size = each.value.tmp }
  environment {
    variables = { WORKGROUP = aws_athena_workgroup.pipeline.name, BUCKET = aws_s3_bucket.data.id }
  }
  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.fn[each.key].name
  }
}

# ---------- IAM: one least-privilege role per function ----------

data "aws_iam_policy_document" "lambda_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "standardize" {
  statement {
    actions   = ["s3:GetObject"]
    resources = ["${local.bucket_arn}/raw/*"]
  }
  statement {
    actions   = ["s3:PutObject"]
    resources = ["${local.bucket_arn}/staged/*", "${local.bucket_arn}/quarantine/*"]
  }
  statement {
    actions   = ["glue:GetDatabase", "glue:CreateDatabase", "glue:GetTable", "glue:CreateTable", "glue:DeleteTable"]
    resources = local.glue
  }
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.fn["standardize"].arn}:*"]
  }
}

data "aws_iam_policy_document" "curate" {
  statement {
    actions   = ["athena:StartQueryExecution", "athena:GetQueryExecution", "athena:GetQueryResults", "athena:StopQueryExecution"]
    resources = [aws_athena_workgroup.pipeline.arn]
  }
  statement {
    actions   = ["athena:GetDataCatalog"]
    resources = ["arn:aws:athena:${var.region}:${local.account}:datacatalog/AwsDataCatalog"]
  }
  statement { # Athena acts with the caller's rights: Iceberg commits are glue:UpdateTable calls
    actions   = ["glue:GetDatabase", "glue:GetTable", "glue:CreateTable", "glue:UpdateTable", "glue:GetPartitions"]
    resources = local.glue
  }
  statement {
    actions   = ["s3:GetBucketLocation", "s3:ListBucket", "s3:ListBucketMultipartUploads"]
    resources = [local.bucket_arn]
  }
  statement {
    actions   = ["s3:GetObject"]
    resources = ["${local.bucket_arn}/staged/*"]
  }
  statement { # VACUUM deletes expired snapshots' files
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"]
    resources = ["${local.bucket_arn}/curated/*"]
  }
  statement {
    actions   = ["s3:GetObject", "s3:PutObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"]
    resources = ["${local.bucket_arn}/athena-results/pipeline/*"]
  }
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.fn["curate"].arn}:*"]
  }
}

data "aws_iam_policy_document" "report" {
  statement {
    actions   = ["s3:PutObject"]
    resources = ["${local.bucket_arn}/reports/*"]
  }
  statement {
    actions   = ["s3:DeleteObject"]
    resources = ["${local.bucket_arn}/staged/*"]
  }
  statement {
    actions   = ["glue:GetTable", "glue:DeleteTable"]
    resources = local.glue
  }
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.fn["report"].arn}:*"]
  }
}

resource "aws_iam_role" "standardize" {
  name               = "droplake-standardize"
  assume_role_policy = data.aws_iam_policy_document.lambda_trust.json
}

resource "aws_iam_role_policy" "standardize" {
  role   = aws_iam_role.standardize.id
  policy = data.aws_iam_policy_document.standardize.json
}

resource "aws_iam_role" "curate" {
  name               = "droplake-curate"
  assume_role_policy = data.aws_iam_policy_document.lambda_trust.json
}

resource "aws_iam_role_policy" "curate" {
  role   = aws_iam_role.curate.id
  policy = data.aws_iam_policy_document.curate.json
}

resource "aws_iam_role" "report" {
  name               = "droplake-report"
  assume_role_policy = data.aws_iam_policy_document.lambda_trust.json
}

resource "aws_iam_role_policy" "report" {
  role   = aws_iam_role.report.id
  policy = data.aws_iam_policy_document.report.json
}

# ---------- Step Functions ----------

data "aws_iam_policy_document" "sfn_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["states.amazonaws.com"]
    }
    condition { # confused-deputy protection
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:states:${var.region}:${local.account}:stateMachine:droplake-*"]
    }
  }
}

data "aws_iam_policy_document" "sfn" {
  statement {
    actions   = ["lambda:InvokeFunction"]
    resources = [for f in aws_lambda_function.fn : f.arn]
  }
  statement {
    actions   = ["dynamodb:UpdateItem"]
    resources = [aws_dynamodb_table.jobs.arn]
  }
  statement { # glue:startJobRun.sync starts the run, then watches it
    actions   = ["glue:StartJobRun", "glue:GetJobRun", "glue:GetJobRuns", "glue:BatchStopJobRun"]
    resources = [aws_glue_job.warehouse.arn]
  }
}

resource "aws_iam_role" "sfn" {
  name               = "droplake-pipeline"
  assume_role_policy = data.aws_iam_policy_document.sfn_trust.json
}

resource "aws_iam_role_policy" "sfn" {
  role   = aws_iam_role.sfn.id
  policy = data.aws_iam_policy_document.sfn.json
}

resource "aws_sfn_state_machine" "pipeline" {
  name     = "droplake-pipeline"
  type     = "STANDARD"
  role_arn = aws_iam_role.sfn.arn
  definition = templatefile("${path.module}/pipeline.asl.json", {
    table       = aws_dynamodb_table.jobs.name
    standardize = aws_lambda_function.fn["standardize"].arn
    curate      = aws_lambda_function.fn["curate"].arn
    report      = aws_lambda_function.fn["report"].arn
    glue_job    = aws_glue_job.warehouse.name
  })
}

# ---------- EventBridge rule + DLQ ----------

resource "aws_cloudwatch_event_rule" "upload" {
  name        = "droplake-upload"
  description = "New CSV under raw/ starts one pipeline execution"
  event_pattern = jsonencode({
    source        = ["aws.s3"]
    "detail-type" = ["Object Created"]
    detail = {
      bucket = { name = [aws_s3_bucket.data.id] }
      object = { key = [{ prefix = "raw/" }] }
    }
  })
}

data "aws_iam_policy_document" "events_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["events.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceArn"
      values   = [aws_cloudwatch_event_rule.upload.arn]
    }
  }
}

resource "aws_iam_role" "events" {
  name               = "droplake-events"
  assume_role_policy = data.aws_iam_policy_document.events_trust.json
}

resource "aws_iam_role_policy" "events" {
  role = aws_iam_role.events.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "states:StartExecution", Resource = aws_sfn_state_machine.pipeline.arn }]
  })
}

resource "aws_sqs_queue" "dlq" {
  name                      = "droplake-events-dlq"
  message_retention_seconds = 1209600 # 14 days to notice and redrive
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue_policy" "dlq" {
  queue_url = aws_sqs_queue.dlq.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "events.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = aws_sqs_queue.dlq.arn
      Condition = { ArnEquals = { "aws:SourceArn" = aws_cloudwatch_event_rule.upload.arn } }
    }]
  })
}

resource "aws_cloudwatch_event_target" "pipeline" {
  rule     = aws_cloudwatch_event_rule.upload.name
  arn      = aws_sfn_state_machine.pipeline.arn
  role_arn = aws_iam_role.events.arn
  retry_policy {
    maximum_event_age_in_seconds = 3600
    maximum_retry_attempts       = 10
  }
  dead_letter_config {
    arn = aws_sqs_queue.dlq.arn
  }
}

# ---------- Alarms, email, budget ----------

resource "aws_sns_topic" "alerts" {
  name = "droplake-alerts"
}

resource "aws_sns_topic_subscription" "email" {
  count     = var.alert_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

resource "aws_cloudwatch_metric_alarm" "pipeline_failed" {
  alarm_name          = "droplake-pipeline-failed"
  namespace           = "AWS/States"
  metric_name         = "ExecutionsFailed"
  dimensions          = { StateMachineArn = aws_sfn_state_machine.pipeline.arn }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "dlq" {
  alarm_name          = "droplake-events-dlq-not-empty"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = aws_sqs_queue.dlq.name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "api_5xx" {
  alarm_name          = "droplake-api-5xx"
  namespace           = "AWS/ApiGateway"
  metric_name         = "5xx"
  dimensions          = { ApiId = aws_apigatewayv2_api.api.id, Stage = "$default" }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 5
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_budgets_budget" "monthly" {
  count        = var.alert_email == "" ? 0 : 1
  name         = "droplake-monthly"
  budget_type  = "COST"
  limit_amount = "1"
  limit_unit   = "USD"
  time_unit    = "MONTHLY"
  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "FORECASTED"
    subscriber_email_addresses = [var.alert_email]
  }
}
