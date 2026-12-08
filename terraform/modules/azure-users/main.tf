// An Entra member account for a team member, the Azure counterpart of modules/aws-users.
// See README.md and hackforla/devops-security#242.
//
// The person gets their first password from the Azure user-bot
// (azure-functions/user-bot), not from here. It acts on users that carry the two
// attributes below: employeeType "hfla-terraform", the Entra stand-in for the AWS
// managed-by tag, and employeeId holding their Slack member ID. Both are set when the
// user is created, which is when the bot looks.

locals {
  // The tenant's default domain.
  domain = "civictechstructure.onmicrosoft.com"
}

// Nobody ever receives this value: the user-bot replaces it with the temporary password
// it DMs, a few seconds after the user is created. It exists because Entra requires a
// password at creation.
resource "random_password" "initial" {
  length      = 24
  min_upper   = 1
  min_lower   = 1
  min_numeric = 1
  min_special = 1
}

resource "azuread_user" "user" {
  user_principal_name = "${var.github_handle}@${local.domain}"
  display_name        = coalesce(var.display_name, var.github_handle)
  mail_nickname       = var.github_handle

  // The user-bot's marker. Change it here and in
  // azure-functions/user-bot/src/process-user.ts (MANAGED_EMPLOYEE_TYPE) together.
  employee_type = "hfla-terraform"
  employee_id   = var.slack_id

  password              = random_password.initial.result
  force_password_change = true

  // Two things this resource must never fight:
  //   - The password. The user-bot resets it, then the person changes it. Terraform
  //     only sets it at creation.
  //   - extensionAttribute1, where the user-bot records what it has done. azuread_user
  //     has no argument for it, so nothing here touches it; keep it that way.
  lifecycle {
    ignore_changes = [password, force_password_change]
  }
}

resource "azuread_group_member" "membership" {
  for_each         = var.groups
  group_object_id  = each.value
  member_object_id = azuread_user.user.object_id
}
