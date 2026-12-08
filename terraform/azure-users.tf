// Entra member accounts for team members, and the two groups that give them Azure access.
// The Azure counterpart of aws-users.tf and aws-groups.tf. See
// modules/azure-users/README.md and hackforla/devops-security#242.
//
// To add someone: copy a module block, set their GitHub handle and Slack member ID, and
// pick a group. On merge the user is created and the Azure user-bot DMs them a temporary
// password. To offboard: delete their block.
//
// Skipped unless var.iam_only is false, like the rest of the Azure resources.

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

// Both mirror the two AWS groups that can run terraform plan. Both get a Key Vault
// data role because a plan refreshes every Key Vault secret Terraform manages, which
// reads its value, and Owner and Reader give no access to vault data. Granted on the
// subscription, so every project vault is covered as it's created.
//
// azure-ops-leads gets Secrets Officer rather than User: ops leads also write secrets,
// e.g. hackforla/incubator's transfer-secrets-to-key-vault script at a cutover (comment
// on #242, 2026-12-02).
//
// Neither group can be assigned Entra directory roles (assignable_to_role defaults to
// false). That keeps the Azure user-bot's User Administrator role able to manage their
// members, and keeps directory roles out of Terraform.
locals {
  azure_user_groups = local.azure_enabled ? {
    "azure-ops-leads" = {
      description = "Owner and Key Vault Secrets Officer on the subscription. The Azure counterpart of the AWS ops-leads group. Managed by hackforla/devops-security."
      roles       = ["Owner", "Key Vault Secrets Officer"]
    }
    "azure-read-only-group" = {
      description = "Reader and Key Vault Secrets User on the subscription. The Azure counterpart of the AWS read-only-group. Managed by hackforla/devops-security."
      roles       = ["Reader", "Key Vault Secrets User"]
    }
  } : {}

  azure_user_group_roles = merge([
    for group, g in local.azure_user_groups : {
      for role in g.roles : "${group}/${role}" => { group = group, role = role }
    }
  ]...)
}

resource "azuread_group" "azure_user" {
  for_each         = local.azure_user_groups
  display_name     = each.key
  description      = each.value.description
  security_enabled = true
  // Two groups with the same name would be ambiguous in role assignments and the portal.
  prevent_duplicate_names = true
}

resource "azurerm_role_assignment" "azure_user_group" {
  for_each             = local.azure_user_group_roles
  scope                = data.azurerm_subscription.current[0].id
  role_definition_name = each.value.role
  principal_id         = azuread_group.azure_user[each.value.group].object_id
  principal_type       = "Group"
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

module "azure_user_ale210" {
  source = "./modules/azure-users"
  count  = local.azure_enabled ? 1 : 0

  github_handle = "ale210"
  slack_id      = "U078B1S0XDM"
  groups        = { "azure-ops-leads" = azuread_group.azure_user["azure-ops-leads"].object_id }
}

// A test account, like testiamuser on AWS. It has no Slack ID, so the user-bot skips it
// and nobody holds its password.
module "azure_user_testazureuser" {
  source = "./modules/azure-users"
  count  = local.azure_enabled ? 1 : 0

  github_handle = "testazureuser"
  groups        = { "azure-read-only-group" = azuread_group.azure_user["azure-read-only-group"].object_id }
}
