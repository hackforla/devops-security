terraform {
  // Pins major and minor; patch releases are still picked up. Without this the
  // dflook plan/apply actions take whatever the latest Terraform release is, so
  // CI silently upgraded itself -- state has been written by 1.7 through 1.16.
  // This line alone chooses the CI Terraform version.
  required_version = "~> 1.16.0"
  // Locking config lives in terraform/prod.backend.tfvars (use_lockfile).
  backend "s3" {
  }
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.64.0"
    }
    // Packages the user-bot Lambda's placeholder code; see user-bot.tf.
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.8.0"
    }
    // Azure resources and Entra (Microsoft Graph) grants; see azure-ci-identities.tf.
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 5.15.0"
    }
    azuread = {
      source  = "hashicorp/azuread"
      version = "~> 3.10.0"
    }
    // The initial password of each Entra user; see modules/azure-users.
    random = {
      source  = "hashicorp/random"
      version = "~> 3.9.0"
    }
    // Only for flexible federated identity credentials, which azurerm cannot create yet.
    azapi = {
      source  = "Azure/azapi"
      version = "~> 2.14.0"
    }
  }
}

// Region and profile come from the ambient environment at run time, not from here.
// managed-by is deliberately distinct from incubator's "terraform-incubator": account
// 035866691871 is written to by two Terraform states, and the tag says which one owns
// a resource. IAM groups and policy attachments cannot be tagged by any AWS API, so
// they carry no managed-by regardless of this block.
provider "aws" {
  default_tags {
    tags = {
      managed-by = "terraform-devops-security"
    }
  }
}

// Azure. Tenant, subscription and identity come from the environment: in CI the
// workflows set ARM_USE_OIDC, ARM_CLIENT_ID, ARM_TENANT_ID and ARM_SUBSCRIPTION_ID;
// locally the providers fall back to `az login`. They sign in as soon as Terraform
// configures them, even when iam_only skips every Azure resource, so a local run needs
// an Azure login. See terraform/azure-ci-bootstrap.md for the identities CI uses.
//
// azurerm has no default_tags, so Azure resources take local.azure_tags explicitly
// (azure-ci-identities.tf).
provider "azurerm" {
  features {}
  // The plan identity is Reader and cannot register resource providers, which azurerm
  // otherwise tries to do when it starts. The subscription's providers are registered
  // by hand (Microsoft.ManagedIdentity is).
  resource_provider_registrations = "none"
}

provider "azuread" {}

provider "azapi" {}
