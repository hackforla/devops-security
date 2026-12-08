output "object_id" {
  description = "The user's Entra object ID."
  value       = azuread_user.user.object_id
}

output "user_principal_name" {
  description = "The user's sign-in name."
  value       = azuread_user.user.user_principal_name
}
