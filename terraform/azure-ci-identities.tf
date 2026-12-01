// This file declares the Azure identities used by hackforla/incubator CI: the Azure
// counterpart of incubator-tf-plan and incubator-tf-apply in aws-gha-oidc-providers.tf.
//
// The two identities used by THIS repo's CI -- devops-security-tf-plan and
// devops-security-tf-apply, in resource group terraform-ci -- are deliberately NOT
// here. They were created by hand on 2026-11-30 and are tagged managed-by=exempt, for
// the same bootstrap reason as the AWS roles: the workflow that would run this
// Terraform has to log in as them first. They are documented in
// azure-ci-bootstrap.md. Do not "fix" their absence by adding them below, and do not
// put anything declared here into terraform-ci.
//
// Everything is skipped unless var.iam_only is false, like cloudtrail.tf: these exist
// only in Hack for LA's Azure tenant. See hackforla/devops-security#238.

locals {
  azure_enabled = !var.iam_only

  // azurerm has no default_tags, so every taggable Azure resource takes this.
  azure_tags = {
    managed-by = "terraform-devops-security"
  }

  // GitHub's numeric IDs for hackforla/incubator and the hackforla org
  // (gh api repos/hackforla/incubator --jq '.id, .owner.id'). Checking them stops a
  // deleted-and-recreated repo with the same name, or the repo transferred out of
  // hackforla, from logging in.
  incubator_repo_ids = "claims['repository_id'] eq '348201813' and claims['repository_owner_id'] eq '11635254'"

  // Mirrors the AWS roles. Plan trusts any ref and pull requests; apply trusts main
  // only, because incubator's apply has admin rights.
  incubator_ci_identities = local.azure_enabled ? {
    plan  = "claims['sub'] matches 'repo:*' and ${local.incubator_repo_ids}"
    apply = "claims['sub'] eq 'repo:hackforla/incubator:ref:refs/heads/main' and ${local.incubator_repo_ids}"
  } : {}

  incubator_ci_azure_roles = local.azure_enabled ? {
    "apply-contributor" = { identity = "apply", role = "Contributor" }
    "apply-rbac-admin"  = { identity = "apply", role = "Role Based Access Control Administrator" }
    "plan-reader"       = { identity = "plan", role = "Reader" }
    "plan-kv-secrets"   = { identity = "plan", role = "Key Vault Secrets User" }
  } : {}

  // Microsoft Graph application permissions. apply can create the shared app
  // registration and manage the ones it owns; plan can read them to refresh state.
  incubator_ci_graph_roles = local.azure_enabled ? {
    "apply-app-readwrite-ownedby" = { identity = "apply", permission = "Application.ReadWrite.OwnedBy" }
    "plan-app-read-all"           = { identity = "plan", permission = "Application.Read.All" }
  } : {}
}

data "azurerm_subscription" "current" {
  count = local.azure_enabled ? 1 : 0
}

resource "azurerm_resource_group" "incubator_ci" {
  count    = local.azure_enabled ? 1 : 0
  name     = "incubator-ci"
  location = "westus2"
  tags     = local.azure_tags
}

resource "azurerm_user_assigned_identity" "incubator_ci" {
  for_each            = local.incubator_ci_identities
  name                = "incubator-tf-${each.key}"
  resource_group_name = azurerm_resource_group.incubator_ci[0].name
  location            = azurerm_resource_group.incubator_ci[0].location
  tags                = local.azure_tags
}

// Flexible federated identity credentials match an expression instead of one exact
// subject. Neither azurerm nor the CLI can create them yet, so this goes straight to
// the ARM API. Schema validation is off because azapi's bundled schema may not know
// claimsMatchingExpression. Credentials can't be tagged.
resource "azapi_resource" "incubator_ci_federated_credential" {
  for_each  = local.incubator_ci_identities
  type      = "Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials@2025-05-31-preview"
  name      = "github-incubator"
  parent_id = azurerm_user_assigned_identity.incubator_ci[each.key].id

  schema_validation_enabled = false

  body = {
    properties = {
      issuer    = "https://token.actions.githubusercontent.com"
      audiences = ["api://AzureADTokenExchange"]
      claimsMatchingExpression = {
        value           = each.value
        languageVersion = 1
      }
    }
  }
}

resource "azurerm_role_assignment" "incubator_ci" {
  for_each             = local.incubator_ci_azure_roles
  scope                = data.azurerm_subscription.current[0].id
  role_definition_name = each.value.role
  principal_id         = azurerm_user_assigned_identity.incubator_ci[each.value.identity].principal_id
  principal_type       = "ServicePrincipal"
}

data "azuread_service_principal" "msgraph" {
  count     = local.azure_enabled ? 1 : 0
  client_id = "00000003-0000-0000-c000-000000000000" // Microsoft Graph
}

resource "azuread_app_role_assignment" "incubator_ci" {
  for_each            = local.incubator_ci_graph_roles
  app_role_id         = data.azuread_service_principal.msgraph[0].app_role_ids[each.value.permission]
  principal_object_id = azurerm_user_assigned_identity.incubator_ci[each.value.identity].principal_id
  resource_object_id  = data.azuread_service_principal.msgraph[0].object_id
}

// hackforla/incubator's AZURE_CLIENT_ID_PLAN and AZURE_CLIENT_ID_APPLY repository
// variables are set by hand from these; this repo has no GitHub provider.
output "incubator_azure_ci_client_ids" {
  description = "Client IDs of incubator's Azure CI identities, keyed plan/apply."
  value       = { for k, v in azurerm_user_assigned_identity.incubator_ci : k => v.client_id }
}
