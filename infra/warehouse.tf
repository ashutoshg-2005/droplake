# Warehouse: after a job is READY in the lake, a Glue Python shell job copies that version into Aurora PostgreSQL
# Serverless. Free plan accounts may only create Aurora in "express configuration": AWS-managed connectivity through
# an internet access gateway (no VPC, no NAT) and IAM-only authentication (no password, no secret). Every client signs
# a 15-minute token with its own IAM role and connects over TLS with pg8000, a pure-Python driver (requirements-pg.txt).

# The AWS provider has no express-configuration argument yet, so the cluster is one CLI call. Same command in cmd and sh.
resource "terraform_data" "warehouse" {
  input = { id = "droplake-warehouse", region = var.region }
  provisioner "local-exec" {
    command = "aws rds create-db-cluster --db-cluster-identifier ${self.input.id} --engine aurora-postgresql --with-express-configuration --region ${self.input.region} --tags Key=project,Value=droplake && aws rds wait db-cluster-available --db-cluster-identifier ${self.input.id} --region ${self.input.region}"
  }
  provisioner "local-exec" {
    when    = destroy
    command = "aws rds delete-db-cluster --db-cluster-identifier ${self.input.id} --skip-final-snapshot --region ${self.input.region}"
  }
}

data "aws_rds_cluster" "warehouse" {
  cluster_identifier = terraform_data.warehouse.output.id
}

locals {
  wh_user    = "postgres" # the express cluster's IAM-enabled owner
  wh_connect = "arn:aws:rds-db:${var.region}:${local.account}:dbuser:${data.aws_rds_cluster.warehouse.cluster_resource_id}/${local.wh_user}"
}

# pg8000 and its pure-Python dependencies, installed by: pip install --no-deps -r requirements-pg.txt -t infra/.build/pg/python
data "archive_file" "pg_layer" {
  type        = "zip"
  source_dir  = "${path.module}/.build/pg"
  output_path = "${path.module}/.build/pg-layer.zip"
}

data "archive_file" "pg_glue" { # Glue wants the packages at the zip's root
  type        = "zip"
  source_dir  = "${path.module}/.build/pg/python"
  output_path = "${path.module}/.build/pg-glue.zip"
}

resource "aws_lambda_layer_version" "pg" {
  layer_name               = "droplake-pg8000"
  filename                 = data.archive_file.pg_layer.output_path
  source_code_hash         = data.archive_file.pg_layer.output_base64sha256
  compatible_runtimes      = ["python3.12"]
  compatible_architectures = ["arm64", "x86_64"]
}

resource "aws_s3_object" "pg_glue" {
  bucket = aws_s3_bucket.data.id
  key    = "glue/pg8000.zip"
  source = data.archive_file.pg_glue.output_path
  etag   = data.archive_file.pg_glue.output_md5
}

# ---------- Glue job ----------

resource "aws_s3_object" "warehouse_load" {
  bucket = aws_s3_bucket.data.id
  key    = "glue/warehouse_load.py"
  source = "${path.module}/../glue/warehouse_load.py"
  etag   = filemd5("${path.module}/../glue/warehouse_load.py")
}

resource "aws_cloudwatch_log_group" "glue" {
  for_each          = toset(["output", "error", "logs-v2"])
  name              = "/aws-glue/python-jobs/${each.key}"
  retention_in_days = 14
}

resource "aws_glue_job" "warehouse" {
  name         = "droplake-warehouse-load"
  role_arn     = aws_iam_role.glue.arn
  max_capacity = 0.0625 # 1/16 DPU, the smallest Python shell job
  timeout      = 15
  command {
    name            = "pythonshell"
    python_version  = "3.9"
    script_location = "s3://${aws_s3_bucket.data.id}/${aws_s3_object.warehouse_load.key}"
  }
  execution_property {
    max_concurrent_runs = 10
  }
  default_arguments = {
    "--extra-py-files" = "s3://${aws_s3_bucket.data.id}/${aws_s3_object.pg_glue.key}"
    "--host"           = data.aws_rds_cluster.warehouse.endpoint
    "--db_user"        = local.wh_user
    "--workgroup"      = aws_athena_workgroup.pipeline.name
    "--bucket"         = aws_s3_bucket.data.id
  }
}

data "aws_iam_policy_document" "glue_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["glue.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account]
    }
  }
}

data "aws_iam_policy_document" "glue" {
  statement {
    actions   = ["s3:GetObject"]
    resources = ["${local.bucket_arn}/glue/*", "${local.bucket_arn}/curated/*"]
  }
  statement {
    actions   = ["s3:GetBucketLocation", "s3:ListBucket"]
    resources = [local.bucket_arn]
  }
  statement {
    actions   = ["s3:GetObject", "s3:PutObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"]
    resources = ["${local.bucket_arn}/athena-results/pipeline/*"]
  }
  statement {
    actions   = ["athena:StartQueryExecution", "athena:GetQueryExecution", "athena:GetQueryResults"]
    resources = [aws_athena_workgroup.pipeline.arn]
  }
  statement {
    actions   = ["athena:GetDataCatalog"]
    resources = ["arn:aws:athena:${var.region}:${local.account}:datacatalog/AwsDataCatalog"]
  }
  statement {
    actions   = ["glue:GetDatabase", "glue:GetTable"]
    resources = local.glue
  }
  statement {
    actions   = ["rds-db:connect"]
    resources = [local.wh_connect]
  }
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents", "logs:CreateLogGroup"]
    resources = ["arn:aws:logs:${var.region}:${local.account}:log-group:/aws-glue/*"]
  }
}

resource "aws_iam_role" "glue" {
  name               = "droplake-glue"
  assume_role_policy = data.aws_iam_policy_document.glue_trust.json
}

resource "aws_iam_role_policy" "glue" {
  role   = aws_iam_role.glue.id
  policy = data.aws_iam_policy_document.glue.json
}

