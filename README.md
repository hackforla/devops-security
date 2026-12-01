# DevOps Security | AWS and Azure Identity Resources

DevOps Security is a code repository used to maintain Hack for L.A.'s identity and access resources as code. On AWS that is Identity and Access Management (IAM): users, groups, policies, and roles. On Azure it is the managed identities other repos' CI logs in with, with their role assignments and Microsoft Graph permissions.

### Technology used

- [Terraform](https://www.terraform.io/)
- [Terraform Docs](https://terraform-docs.io/)
- [AWS CLI](https://aws.amazon.com/cli/)
- [Azure CLI](https://learn.microsoft.com/en-us/cli/azure/)

The Azure identities this repo's Terraform workflows log in with were made by hand and aren't in Terraform. See [terraform/azure-ci-bootstrap.md](terraform/azure-ci-bootstrap.md).

# How to contribute

- Join the DevOps Community of Practice (CoP).
- To contribute to the codebase, follow the [CONTRIBUTING.md](CONTRIBUTING.md) guide.


# Contact info

This repo is maintained by the DevOps team. Reach out to our [CoP leads](https://github.com/hackforla/devops/wiki/Community#devops-community-of-practice-cop-leads) on Slack with questions or attend a [community meeting](https://github.com/hackforla/devops/wiki/CoP-Meetings)


### Licensing

[MIT License](/LICENSE)

*this readme file sourced from [Jessica Sand](http://jessicasand.com/other-stuff/just-enough-docs/)*
