terraform {
  required_version = ">= 1.10"
  required_providers {
    aws     = { source = "hashicorp/aws", version = "~> 6.0" }
    archive = { source = "hashicorp/archive", version = "~> 2.7" }
    random  = { source = "hashicorp/random", version = "~> 3.6" }
  }
  # bucket comes from backend.hcl (output of infra/bootstrap)
  backend "s3" {
    key          = "droplake/terraform.tfstate"
    region       = "eu-north-1"
    use_lockfile = true # S3-native locking, no DynamoDB lock table
    encrypt      = true
  }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { project = "droplake" }
  }
}

variable "region" {
  type    = string
  default = "eu-north-1"
}

variable "alert_email" {
  description = "Gets pipeline-failure alarms and the $1 budget alert. Empty = no email resources."
  type        = string
  default     = ""
}

variable "local_origin" {
  description = "Origin of `next dev` (e.g. http://localhost:3000), allowed for sign-in redirects, CORS and uploads. Leave empty for the live stack; set it only on a dev apply."
  type        = string
  default     = ""
}

data "aws_caller_identity" "me" {}

resource "random_id" "suffix" {
  byte_length = 3
}

locals {
  account = data.aws_caller_identity.me.account_id
  suffix  = random_id.suffix.hex
  bucket  = "droplake-data-${local.suffix}"
  origins = compact(["https://${aws_cloudfront_distribution.site.domain_name}", var.local_origin])
  glue = [
    "arn:aws:glue:${var.region}:${local.account}:catalog",
    "arn:aws:glue:${var.region}:${local.account}:database/dl_*",
    "arn:aws:glue:${var.region}:${local.account}:table/dl_*/*",
  ]
}

output "site_url" {
  value = "https://${aws_cloudfront_distribution.site.domain_name}"
}

output "site_bucket" {
  value = aws_s3_bucket.site.id
}

output "site_distribution_id" {
  value = aws_cloudfront_distribution.site.id
}

output "api_url" {
  value = aws_apigatewayv2_api.api.api_endpoint
}

output "data_bucket" {
  value = aws_s3_bucket.data.id
}

output "state_machine_arn" {
  value = aws_sfn_state_machine.pipeline.arn
}

output "portal_config" {
  description = "Written to the site as /config.json; copy to web/public/config.json for `next dev`."
  value       = local.portal_config
}
