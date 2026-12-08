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
<!-- END_TF_DOCS -->
