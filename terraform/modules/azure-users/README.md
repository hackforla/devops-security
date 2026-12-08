# Azure users

This module creates an Entra member account for a team member in the CIVIC TECH STRUCTURE
tenant: the Azure counterpart of [`aws-users`](../aws-users/). Users are declared in
[`azure-users.tf`](../../azure-users.tf), one module block each.

- **User name:** `<github_handle>@civictechstructure.onmicrosoft.com`. The display name
  defaults to the handle too, so no personal email or real name goes into this public repo.
- **First password:** Terraform sets a random one that nobody ever sees. The
  [Azure user-bot](../../../azure-functions/user-bot/README.md) replaces it seconds later
  with a temporary password it DMs to the person on Slack, at their `slack_id`. They must
  change it at first sign-in, and Azure then takes them through MFA setup.
  - **Without a `slack_id`, nobody receives a password** and the account can't be signed
    into. The bot skips it.
  - The bot acts on the account because it carries `employeeType = hfla-terraform` and the
    Slack ID in `employeeId`, both set when the user is created.
- **Groups:** pass the groups the person belongs to, as name => object ID. The two that grant
  Azure access are in `azure-users.tf`:
  - `azure-ops-leads`: Owner and Key Vault Secrets Officer on the subscription, the
    counterpart of `ops-leads`.
  - `azure-read-only-group`: Reader and Key Vault Secrets User, the counterpart of
    `read-only-group`.

  **Adding someone to `azure-ops-leads` makes them Owner of the subscription.** Review that
  PR as you would one adding someone to `ops-leads`.

Two things this module must never manage, because the user-bot owns them:

- **The password** after creation (`ignore_changes`).
- **`extensionAttribute1`**, where the bot records what it has done. `azuread_user` has no
  argument for it.

## Offboarding

Delete the person's module block. On apply, Entra **soft-deletes** the user: it sits in
"Deleted users" for 30 days and can be restored from there, then it's purged. Their group
memberships go with it.

To give someone a new password without offboarding them, use the user-bot's resend marker
(`azure-functions/user-bot/README.md`, "When a send fails").

<!-- BEGIN_TF_DOCS -->
## Requirements

No requirements.

## Providers

| Name | Version |
|------|---------|
| <a name="provider_azuread"></a> [azuread](#provider\_azuread) | n/a |
| <a name="provider_random"></a> [random](#provider\_random) | n/a |

## Modules

No modules.

## Resources

| Name | Type |
|------|------|
| [azuread_group_member.membership](https://registry.terraform.io/providers/hashicorp/azuread/latest/docs/resources/group_member) | resource |
| [azuread_user.user](https://registry.terraform.io/providers/hashicorp/azuread/latest/docs/resources/user) | resource |
| [random_password.initial](https://registry.terraform.io/providers/hashicorp/random/latest/docs/resources/password) | resource |

## Inputs

| Name | Description | Type | Default | Required |
|------|-------------|------|---------|:--------:|
| <a name="input_display_name"></a> [display\_name](#input\_display\_name) | The name shown in Entra. Defaults to the GitHub handle, which keeps real names out of this public repo. | `string` | `null` | no |
| <a name="input_github_handle"></a> [github\_handle](#input\_github\_handle) | The person's GitHub handle. Their Entra user name is <github\_handle>@civictechstructure.onmicrosoft.com, so no personal email goes into this public repo. | `string` | n/a | yes |
| <a name="input_groups"></a> [groups](#input\_groups) | The Entra groups the user should be a member of, as group name => group object ID. | `map(string)` | `{}` | no |
| <a name="input_slack_id"></a> [slack\_id](#input\_slack\_id) | Slack member ID of the person this user belongs to (Slack profile > Copy member ID). Stored as the user's employeeId, which the Azure user-bot reads to DM them a temporary password. Without it the bot skips the user and nobody receives a password. | `string` | `null` | no |

## Outputs

| Name | Description |
|------|-------------|
| <a name="output_object_id"></a> [object\_id](#output\_object\_id) | The user's Entra object ID. |
| <a name="output_user_principal_name"></a> [user\_principal\_name](#output\_user\_principal\_name) | The user's sign-in name. |
<!-- END_TF_DOCS -->
