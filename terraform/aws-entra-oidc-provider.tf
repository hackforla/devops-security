// Lets AWS trust tokens issued by Hack for LA's Entra tenant ("CIVIC TECH STRUCTURE"),
// so incubator apps running on Azure can assume AWS roles. Each app's credential sidecar
// (hackforla/incubator#312) exchanges its managed identity token for AWS credentials with
// sts:AssumeRoleWithWebIdentity. The per-project roles that trust this provider are
// created in hackforla/incubator, next to each project (hackforla/incubator#313).
// See hackforla/devops-security#236.
//
// Skipped unless var.iam_only is false, like cloudtrail.tf and azure-ci-identities.tf: it
// trusts Hack for LA's tenant, so it means nothing in a contributor's own AWS account.

resource "aws_iam_openid_connect_provider" "entra" {
  count = var.iam_only ? 0 : 1

  // Must equal the managed identity token's `iss` claim exactly, trailing slash
  // included, or AWS rejects the token. Recorded from a live token in
  // hackforla/incubator#307. Managed identity tokens are v1, issued by sts.windows.net.
  url = "https://sts.windows.net/8d4de52f-0fe7-43d5-a950-f268f4a09ead/"

  // The audience the sidecars request: the client ID of the app registration
  // `incubator-aws-credential-audience`, which hackforla/incubator creates (its root
  // output azure_aws_credential_audience_client_id). Hard-coded because this repo can't
  // read incubator's state. If that registration is ever recreated, its client ID
  // changes and this must follow.
  client_id_list = ["bb422364-5f6c-4950-bc83-170463db0a53"]

  // No thumbprint_list: AWS no longer needs one for this issuer and fills it in itself.
}

output "entra_oidc_provider_arn" {
  description = "ARN of the IAM OIDC provider for Hack for LA's Entra tenant, for roles assumed by apps on Azure. Null when iam_only is true."
  value       = one(aws_iam_openid_connect_provider.entra[*].arn)
}
