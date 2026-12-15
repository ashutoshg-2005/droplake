# Cognito (managed login, PKCE) -> HTTP API (JWT authorizer) -> one api Lambda
# User SQL runs under a separate "query" role, assumed per request with a session policy for that user only.

# ---------- Cognito ----------

resource "aws_cognito_user_pool" "users" {
  name                     = "droplake-users"
  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]
  deletion_protection      = "INACTIVE"
  password_policy {
    minimum_length    = 10
    require_lowercase = true
    require_numbers   = true
    require_symbols   = false
    require_uppercase = false
  }
  account_recovery_setting {
    recovery_mechanism {
      name     = "verified_email"
      priority = 1
    }
  }
}

resource "aws_cognito_user_pool_domain" "users" {
  domain                = "droplake-${local.suffix}"
  user_pool_id          = aws_cognito_user_pool.users.id
  managed_login_version = 1 # classic hosted UI, no branding resource needed
}

resource "aws_cognito_user_pool_client" "portal" {
  name                                 = "droplake-portal"
  user_pool_id                         = aws_cognito_user_pool.users.id
  generate_secret                      = false # public SPA client: auth code + PKCE
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid", "email", "profile"]
  supported_identity_providers         = ["COGNITO"]
  callback_urls                        = [for o in local.origins : "${o}/auth/callback/"]
  logout_urls                          = [for o in local.origins : "${o}/"]
  explicit_auth_flows                  = ["ALLOW_REFRESH_TOKEN_AUTH", "ALLOW_USER_SRP_AUTH"]
  prevent_user_existence_errors        = "ENABLED"
  access_token_validity                = 1
  id_token_validity                    = 1
  refresh_token_validity               = 7
  token_validity_units {
    access_token  = "hours"
    id_token      = "hours"
    refresh_token = "days"
  }
}

# ---------- DynamoDB ----------

resource "aws_dynamodb_table" "jobs" {
  name           = "droplake-jobs"
  billing_mode   = "PROVISIONED" # 5/5 + 5/5 stays inside the always-free 25 RCU/WCU
  read_capacity  = 5
  write_capacity = 5
  hash_key       = "pk" # Cognito sub
  range_key      = "sk" # job id

  attribute {
    name = "pk"
    type = "S"
  }
  attribute {
    name = "sk"
    type = "S"
  }
}

# ---------- api Lambda ----------

locals {
  api_env = {
    BUCKET            = aws_s3_bucket.data.id
    TABLE             = aws_dynamodb_table.jobs.name
    STATE_MACHINE_ARN = aws_sfn_state_machine.pipeline.arn
    QUERY_ROLE_ARN    = aws_iam_role.query.arn
    USERS_WORKGROUP   = aws_athena_workgroup.users.name
    LOG_GROUPS        = join(",", concat([for k in ["standardize", "curate", "report"] : aws_cloudwatch_log_group.fn[k].name], [aws_cloudwatch_log_group.glue["output"].name]))
    WH_CLUSTER_ID     = data.aws_rds_cluster.warehouse.cluster_identifier
    WH_HOST           = data.aws_rds_cluster.warehouse.endpoint
    WH_USER           = local.wh_user
  }
  portal_config = {
    region        = var.region
    apiUrl        = aws_apigatewayv2_api.api.api_endpoint
    authority     = "https://${aws_cognito_user_pool.users.endpoint}"
    clientId      = aws_cognito_user_pool_client.portal.id
    cognitoDomain = "https://${aws_cognito_user_pool_domain.users.domain}.auth.${var.region}.amazoncognito.com"
  }
}

resource "aws_lambda_function" "api" {
  function_name    = "droplake-api"
  role             = aws_iam_role.api.arn
  handler          = "api.handler"
  runtime          = "python3.12"
  architectures    = ["arm64"]
  filename         = data.archive_file.src.output_path
  source_code_hash = data.archive_file.src.output_base64sha256
  timeout          = 29
  memory_size      = 256
  layers           = [aws_lambda_layer_version.pg.arn]
  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.fn["api"].name
  }
  environment {
    variables = local.api_env
  }
}

resource "aws_iam_role" "api" {
  name               = "droplake-api"
  assume_role_policy = data.aws_iam_policy_document.lambda_trust.json
}

data "aws_iam_policy_document" "api" {
  statement {
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:Query"]
    resources = [aws_dynamodb_table.jobs.arn, "${aws_dynamodb_table.jobs.arn}/index/*"]
  }
  statement { # PutObject signs the browser's presigned POST
    actions   = ["s3:PutObject"]
    resources = ["${local.bucket_arn}/raw/*"]
  }
  statement { # also signs the Lake page's download links
    actions   = ["s3:GetObject"]
    resources = [for p in ["raw", "quarantine", "reports", "curated"] : "${local.bucket_arn}/${p}/*"]
  }
  statement {
    actions   = ["s3:ListBucket"]
    resources = [local.bucket_arn]
  }
  statement {
    actions   = ["s3:DeleteObject"]
    resources = [for p in ["raw", "staged", "quarantine", "curated", "reports"] : "${local.bucket_arn}/${p}/*"]
  }
  statement {
    actions   = ["states:StartExecution"]
    resources = [aws_sfn_state_machine.pipeline.arn]
  }
  statement {
    actions   = ["states:DescribeExecution", "states:GetExecutionHistory", "states:RedriveExecution"]
    resources = ["arn:aws:states:${var.region}:${local.account}:execution:${aws_sfn_state_machine.pipeline.name}:*"]
  }
  statement {
    actions   = ["glue:GetTables", "glue:GetTable", "glue:DeleteTable"]
    resources = local.glue
  }
  statement {
    actions   = ["logs:StartQuery"]
    resources = concat([for k in ["standardize", "curate", "report"] : "${aws_cloudwatch_log_group.fn[k].arn}:*"], ["${aws_cloudwatch_log_group.glue["output"].arn}:*"])
  }
  statement { # no resource-level permissions
    actions   = ["logs:GetQueryResults"]
    resources = ["*"]
  }
  statement { # warehouse reads; the API only ever names the caller's own schema
    actions   = ["rds-db:connect"]
    resources = [local.wh_connect]
  }
  statement {
    actions   = ["rds:DescribeDBClusters"]
    resources = [data.aws_rds_cluster.warehouse.arn]
  }
  statement {
    actions   = ["sts:AssumeRole"]
    resources = [aws_iam_role.query.arn]
  }
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.fn["api"].arn}:*"]
  }
}

resource "aws_iam_role_policy" "api" {
  role   = aws_iam_role.api.id
  policy = data.aws_iam_policy_document.api.json
}

# ---------- query role: the ceiling for every user's SQL; the API narrows it to one user per session ----------

resource "aws_iam_role" "query" {
  name = "droplake-query"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { AWS = aws_iam_role.api.arn }
      Action    = "sts:AssumeRole"
    }]
  })
}

data "aws_iam_policy_document" "query" {
  statement {
    actions   = ["athena:StartQueryExecution", "athena:GetQueryExecution", "athena:GetQueryResults", "athena:StopQueryExecution"]
    resources = [aws_athena_workgroup.users.arn]
  }
  statement {
    actions   = ["glue:GetDatabase", "glue:GetTable", "glue:GetTables", "glue:GetPartitions"]
    resources = local.glue
  }
  statement {
    actions   = ["s3:GetBucketLocation", "s3:ListBucket", "s3:ListBucketMultipartUploads"]
    resources = [local.bucket_arn]
  }
  statement {
    actions   = ["s3:GetObject"]
    resources = ["${local.bucket_arn}/curated/*"]
  }
  statement {
    actions   = ["s3:GetObject", "s3:PutObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"]
    resources = ["${local.bucket_arn}/athena-results/users/*"]
  }
}

resource "aws_iam_role_policy" "query" {
  role   = aws_iam_role.query.id
  policy = data.aws_iam_policy_document.query.json
}

# ---------- HTTP API ----------

resource "aws_apigatewayv2_api" "api" {
  name          = "droplake-api"
  protocol_type = "HTTP"
  cors_configuration {
    allow_origins = local.origins
    allow_methods = ["GET", "POST", "DELETE"]
    allow_headers = ["authorization", "content-type"]
    max_age       = 3600
  }
}

resource "aws_apigatewayv2_authorizer" "jwt" {
  api_id           = aws_apigatewayv2_api.api.id
  name             = "cognito"
  authorizer_type  = "JWT"
  identity_sources = ["$request.header.Authorization"]
  jwt_configuration {
    audience = [aws_cognito_user_pool_client.portal.id] # checked against client_id in access tokens
    issuer   = "https://${aws_cognito_user_pool.users.endpoint}"
  }
}

resource "aws_apigatewayv2_integration" "api" {
  api_id                 = aws_apigatewayv2_api.api.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.api.invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "api" {
  for_each = toset([
    "POST /uploads",
    "GET /jobs",
    "GET /jobs/{id}",
    "DELETE /jobs/{id}",
    "POST /jobs/{id}/redrive",
    "POST /jobs/{id}/replay",
    "GET /jobs/{id}/logs",
    "GET /tables",
    "POST /query",
    "GET /query/{qid}",
    "GET /health",
    "GET /lake",
    "GET /lake/download",
    "GET /rejected",
    "GET /tables/{name}",
    "GET /warehouse",
    "GET /warehouse/{name}",
    "GET /monitoring",
    "GET /cost",
  ])
  api_id             = aws_apigatewayv2_api.api.id
  route_key          = each.key
  target             = "integrations/${aws_apigatewayv2_integration.api.id}"
  authorization_type = "JWT"
  authorizer_id      = aws_apigatewayv2_authorizer.jwt.id
}

resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.api.id
  name        = "$default"
  auto_deploy = true
  default_route_settings {
    throttling_burst_limit = 20
    throttling_rate_limit  = 10
  }
}

resource "aws_lambda_permission" "api" {
  statement_id  = "apigw"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.api.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.api.execution_arn}/*/*"
}
