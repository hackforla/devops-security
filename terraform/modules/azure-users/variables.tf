variable "github_handle" {
  description = "The person's GitHub handle. Their Entra user name is <github_handle>@civictechstructure.onmicrosoft.com, so no personal email goes into this public repo."
  type        = string

  validation {
    // GitHub handles: letters, digits and single hyphens, up to 39 characters. Checked
    // because the handle becomes the user principal name.
    condition     = can(regex("^[A-Za-z0-9](?:[A-Za-z0-9]|-[A-Za-z0-9]){0,38}$", var.github_handle))
    error_message = "github_handle must be a GitHub handle: letters, digits and single hyphens, up to 39 characters."
  }
}

variable "display_name" {
  description = "The name shown in Entra. Defaults to the GitHub handle, which keeps real names out of this public repo."
  type        = string
  default     = null
}

// The member ID, not the @handle. Same reasoning and check as in modules/aws-users:
// Slack's API needs the ID to send a DM, so a handle here would send the user-bot's
// message nowhere.
variable "slack_id" {
  description = "Slack member ID of the person this user belongs to (Slack profile > Copy member ID). Stored as the user's employeeId, which the Azure user-bot reads to DM them a temporary password. Without it the bot skips the user and nobody receives a password."
  type        = string
  default     = null

  validation {
    condition     = var.slack_id == null ? true : can(regex("^[UW][A-Z0-9]{8,}$", var.slack_id))
    error_message = "slack_id must be a Slack member ID such as U0123456789, not an @handle or display name."
  }
}

// A map rather than a list so the memberships are keyed by name: a group created in the
// same apply has no object ID until then, and for_each can't key on an unknown value.
variable "groups" {
  description = "The Entra groups the user should be a member of, as group name => group object ID."
  type        = map(string)
  default     = {}
}
