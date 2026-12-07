// The Azure user-bot: when a new Entra user is created for a team member, it sets a
// temporary password. It is the Azure counterpart of the user-bot Lambda in
// user-bot.tf. See hackforla/devops-security#243 and azure-functions/user-bot/README.md.
//
// Terraform owns everything about the Function App except its code, which
// .github/workflows/azure-user-bot-deploy.yml builds and ships, logged in as the
// user-bot-deploy identity declared below. Nothing here deploys code, so the two never
// overwrite each other.
//
// Four things are deliberately done by hand, because neither CI identity can do them.
// The README's "Hand steps" section lists them:
//   - registering the resource providers this file needs, since the plan identity is
//     Reader and azurerm is told not to register providers (backend.tf);
//   - giving the Function's identity the User Administrator directory role, without
//     which Microsoft Graph refuses an app-only password reset. Apply holds no
//     RoleManagement permission, so a Global Administrator does this;
//   - setting the graph-client-state secret in the Key Vault, so its value never
//     appears in Terraform state, like the AWS bot's Slack token;
//   - setting the AZURE_CLIENT_ID_USER_BOT_DEPLOY repository variable from the output.
//
// Skipped unless var.iam_only is false, like the rest of the Azure resources.

locals {
  user_bot_azure = local.azure_enabled ? 1 : 0

  // Next to devops-security's other Azure resources. Identities are global, but the
  // Function App, its plan and its storage are regional.
  user_bot_location = "westus2"

  // GitHub's numeric IDs for hackforla/devops-security and the hackforla org
  // (gh api repos/hackforla/devops-security --jq '.id, .owner.id'). Same check as the
  // hand-made CI identities in azure-ci-bootstrap.md.
  devops_security_repo_ids = "claims['repository_id'] eq '744797221' and claims['repository_owner_id'] eq '11635254'"

  // Roles the Function's identity holds on its own storage account and vault.
  //   Storage Blob Data Owner: the Functions host keeps its leases and keys in blobs,
  //     and reads the deployment package.
  //   Storage Queue Data Contributor: the notifications queue, both ends.
  //   Key Vault Secrets User: reads graph-client-state (and, from #245, the Slack token).
  user_bot_function_roles = local.azure_enabled ? {
    "blob-data-owner"        = { scope = "storage", role = "Storage Blob Data Owner" }
    "queue-data-contributor" = { scope = "storage", role = "Storage Queue Data Contributor" }
    "kv-secrets-user"        = { scope = "vault", role = "Key Vault Secrets User" }
  } : {}
}

data "azurerm_client_config" "current" {
  count = local.user_bot_azure
}

resource "azurerm_resource_group" "user_bot" {
  count    = local.user_bot_azure
  name     = "user-bot"
  location = local.user_bot_location
  tags     = local.azure_tags
}

// ---------------------------------------------------------------------------
// Identities
// ---------------------------------------------------------------------------

// What the Function runs as: storage, Key Vault and Microsoft Graph.
resource "azurerm_user_assigned_identity" "user_bot" {
  count               = local.user_bot_azure
  name                = "user-bot"
  resource_group_name = azurerm_resource_group.user_bot[0].name
  location            = azurerm_resource_group.user_bot[0].location
  tags                = local.azure_tags
}

// What azure-user-bot-deploy.yml logs in as. The Azure counterpart of
// devops-security-user-bot-deploy in aws-gha-oidc-providers.tf.
resource "azurerm_user_assigned_identity" "user_bot_deploy" {
  count               = local.user_bot_azure
  name                = "user-bot-deploy"
  resource_group_name = azurerm_resource_group.user_bot[0].name
  location            = azurerm_resource_group.user_bot[0].location
  tags                = local.azure_tags
}

// Trusts main only, so a manual run of the deploy workflow from any other branch is
// refused at login rather than shipping unreviewed code. A flexible credential, like
// incubator's in azure-ci-identities.tf, so the repository IDs can be checked too.
resource "azapi_resource" "user_bot_deploy_federated_credential" {
  count     = local.user_bot_azure
  type      = "Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials@2025-05-31-preview"
  name      = "github-devops-security"
  parent_id = azurerm_user_assigned_identity.user_bot_deploy[0].id

  schema_validation_enabled = false

  body = {
    properties = {
      issuer    = "https://token.actions.githubusercontent.com"
      audiences = ["api://AzureADTokenExchange"]
      claimsMatchingExpression = {
        value           = "claims['sub'] eq 'repo:hackforla/devops-security:ref:refs/heads/main' and ${local.devops_security_repo_ids}"
        languageVersion = 1
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Storage: the host's own storage, the deployment package and the queue
// ---------------------------------------------------------------------------

// Shared keys are off, so everything reaches it through Entra identities. Containers and
// queues are declared through storage_account_id, which goes through the Azure Resource
// Manager rather than the storage data plane, so the Reader plan identity can refresh them.
resource "azurerm_storage_account" "user_bot" {
  count                           = local.user_bot_azure
  name                            = "hflauserbot"
  resource_group_name             = azurerm_resource_group.user_bot[0].name
  location                        = azurerm_resource_group.user_bot[0].location
  account_kind                    = "StorageV2"
  account_tier                    = "Standard"
  account_replication_type        = "LRS"
  min_tls_version                 = "TLS1_2"
  shared_access_key_enabled       = false
  default_to_oauth_authentication = true
  allow_nested_items_to_be_public = false
  tags                            = local.azure_tags
}

resource "azurerm_storage_container" "user_bot_deployments" {
  count                 = local.user_bot_azure
  name                  = "deployments"
  storage_account_id    = azurerm_storage_account.user_bot[0].id
  container_access_type = "private"
}

// The HTTP function puts one message per user ID here and answers Microsoft Graph at
// once; the queue function does the slow part. Graph allows its endpoint 3 seconds.
// Must match QUEUE_NAME in azure-functions/user-bot/src/index.ts. The Functions host
// creates the matching -poison queue itself.
resource "azurerm_storage_queue" "user_bot_notifications" {
  count              = local.user_bot_azure
  name               = "user-bot-notifications"
  storage_account_id = azurerm_storage_account.user_bot[0].id
}

// ---------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------

resource "azurerm_log_analytics_workspace" "user_bot" {
  count               = local.user_bot_azure
  name                = "user-bot"
  resource_group_name = azurerm_resource_group.user_bot[0].name
  location            = azurerm_resource_group.user_bot[0].location
  sku                 = "PerGB2018"
  // The same 90 days as the Lambda's log group.
  retention_in_days = 90
  tags              = local.azure_tags
}

resource "azurerm_application_insights" "user_bot" {
  count               = local.user_bot_azure
  name                = "user-bot"
  resource_group_name = azurerm_resource_group.user_bot[0].name
  location            = azurerm_resource_group.user_bot[0].location
  application_type    = "Node.JS"
  workspace_id        = azurerm_log_analytics_workspace.user_bot[0].id
  tags                = local.azure_tags
}

// ---------------------------------------------------------------------------
// Key Vault
// ---------------------------------------------------------------------------

// Holds graph-client-state, the shared secret Microsoft Graph echoes in every
// notification, and from #245 the Slack bot token. Both are set by hand, so Terraform
// never reads vault data and the plan identity needs no vault role. RBAC mode, like
// incubator's vaults.
resource "azurerm_key_vault" "user_bot" {
  count                      = local.user_bot_azure
  name                       = "hfla-user-bot"
  resource_group_name        = azurerm_resource_group.user_bot[0].name
  location                   = azurerm_resource_group.user_bot[0].location
  tenant_id                  = data.azurerm_client_config.current[0].tenant_id
  sku_name                   = "standard"
  rbac_authorization_enabled = true
  // The minimum, so a deleted vault does not hold its name for long. Its secrets are
  // set by hand and can be set again.
  soft_delete_retention_days = 7
  purge_protection_enabled   = false
  tags                       = local.azure_tags
}

// ---------------------------------------------------------------------------
// Function App
// ---------------------------------------------------------------------------

resource "azurerm_service_plan" "user_bot" {
  count               = local.user_bot_azure
  name                = "user-bot"
  resource_group_name = azurerm_resource_group.user_bot[0].name
  location            = azurerm_resource_group.user_bot[0].location
  os_type             = "Linux"
  sku_name            = "FC1" // Flex Consumption
  tags                = local.azure_tags
}

resource "azurerm_function_app_flex_consumption" "user_bot" {
  count               = local.user_bot_azure
  name                = "hfla-user-bot"
  resource_group_name = azurerm_resource_group.user_bot[0].name
  location            = azurerm_resource_group.user_bot[0].location
  service_plan_id     = azurerm_service_plan.user_bot[0].id

  // Must match azure-functions/user-bot/.nvmrc, which is what CI builds and tests with.
  runtime_name    = "node"
  runtime_version = "24"

  // One instance, together with batchSize 1 in host.json, means users are processed one
  // at a time. Microsoft Graph has no conditional write, so two invocations handling the
  // same user at once could both reset the password; running serially is what stops it.
  maximum_instance_count = 1
  instance_memory_in_mb  = 512

  storage_container_type            = "blobContainer"
  storage_container_endpoint        = "${azurerm_storage_account.user_bot[0].primary_blob_endpoint}${azurerm_storage_container.user_bot_deployments[0].name}"
  storage_authentication_type       = "UserAssignedIdentity"
  storage_user_assigned_identity_id = azurerm_user_assigned_identity.user_bot[0].id

  https_only                                     = true
  webdeploy_publish_basic_authentication_enabled = false

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.user_bot[0].id]
  }

  site_config {
    application_insights_connection_string = azurerm_application_insights.user_bot[0].connection_string
  }

  app_settings = {
    // The host's own storage, reached as the Function's identity rather than with a key.
    // The queue functions use the same connection.
    "AzureWebJobsStorage__credential"      = "managedidentity"
    "AzureWebJobsStorage__clientId"        = azurerm_user_assigned_identity.user_bot[0].client_id
    "AzureWebJobsStorage__blobServiceUri"  = azurerm_storage_account.user_bot[0].primary_blob_endpoint
    "AzureWebJobsStorage__queueServiceUri" = azurerm_storage_account.user_bot[0].primary_queue_endpoint

    // Read by src/index.ts: which identity to get Graph and Key Vault tokens as, and
    // which vault holds graph-client-state.
    "AZURE_CLIENT_ID" = azurerm_user_assigned_identity.user_bot[0].client_id
    "KEY_VAULT_URL"   = azurerm_key_vault.user_bot[0].vault_uri
  }

  tags = local.azure_tags

  // Without its storage roles the host cannot start, and the first deploy would fail.
  depends_on = [azurerm_role_assignment.user_bot_function]
}

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

resource "azurerm_role_assignment" "user_bot_function" {
  for_each             = local.user_bot_function_roles
  scope                = each.value.scope == "storage" ? azurerm_storage_account.user_bot[0].id : azurerm_key_vault.user_bot[0].id
  role_definition_name = each.value.role
  principal_id         = azurerm_user_assigned_identity.user_bot[0].principal_id
  principal_type       = "ServicePrincipal"
}

// Lets the deploy workflow publish code to this one Function App and nothing else.
resource "azurerm_role_assignment" "user_bot_deploy" {
  count                = local.user_bot_azure
  scope                = azurerm_function_app_flex_consumption.user_bot[0].id
  role_definition_name = "Website Contributor"
  principal_id         = azurerm_user_assigned_identity.user_bot_deploy[0].principal_id
  principal_type       = "ServicePrincipal"
}

// User.ReadWrite.All covers both writes the bot makes, in one request: the password
// (passwordProfile) and its processed marker (onPremisesExtensionAttributes). Microsoft
// documents User-PasswordProfile.ReadWrite.All as enough for the password alone, but not
// for the marker. On its own it is still not enough for the password: an app-only reset
// also needs the User Administrator directory role, assigned by hand (see the header).
//
// Neither is scoped to the bot's own users. The tenant has no Entra ID P1 licence, which
// restricted-management administrative units need, so the Function's code is the only
// check: it acts only on users with employeeType hfla-terraform. Like the AWS bot's
// managed-by tag check, but without IAM enforcing it as well.
resource "azuread_app_role_assignment" "user_bot_graph" {
  count               = local.user_bot_azure
  app_role_id         = data.azuread_service_principal.msgraph[0].app_role_ids["User.ReadWrite.All"]
  principal_object_id = azurerm_user_assigned_identity.user_bot[0].principal_id
  resource_object_id  = data.azuread_service_principal.msgraph[0].object_id
}

// ---------------------------------------------------------------------------
// Outputs
// ---------------------------------------------------------------------------

// #244's Graph subscription points at https://<this>/api/notifications.
output "azure_user_bot_hostname" {
  description = "Hostname of the Azure user-bot Function App."
  value       = one(azurerm_function_app_flex_consumption.user_bot[*].default_hostname)
}

// Set by hand as this repo's AZURE_CLIENT_ID_USER_BOT_DEPLOY Actions variable.
output "azure_user_bot_deploy_client_id" {
  description = "Client ID of the identity azure-user-bot-deploy.yml logs in as."
  value       = one(azurerm_user_assigned_identity.user_bot_deploy[*].client_id)
}

// The principal a Global Administrator gives the User Administrator role, by hand.
output "azure_user_bot_principal_id" {
  description = "Object ID of the Azure user-bot Function's identity."
  value       = one(azurerm_user_assigned_identity.user_bot[*].principal_id)
}
