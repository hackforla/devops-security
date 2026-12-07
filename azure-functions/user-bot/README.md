# Azure user-bot

An Azure Function that gives a new team member's Entra account a temporary password. It
is the Azure counterpart of the [AWS user-bot Lambda](../../lambda/user-bot/README.md),
and was added in [#243](https://github.com/hackforla/devops-security/issues/243).

Until [#245](https://github.com/hackforla/devops-security/issues/245) connects Slack, it
hands the message to a stub sender. The stub logs who would have been messaged and
sends nothing. Until [#244](https://github.com/hackforla/devops-security/issues/244)
subscribes it to Microsoft Graph, nothing calls it except a test.

## When it runs and what it does

Microsoft Graph posts a change notification to `https://<host>/api/notifications`
whenever a user in the tenant changes. Users have no "created" change type, so a new user
arrives as `updated`, the same as every later change.

1. **`notifications`** (HTTP) answers Graph's validation request by echoing
   `validationToken`. For change notifications, it drops any whose `clientState` doesn't
   match the `graph-client-state` secret, puts each user ID on the
   `user-bot-notifications` queue, and returns `202`. It makes no Graph calls, because
   Graph allows the endpoint only 3 seconds.
2. **`process-user`** (queue) reads the user from Graph and acts only if all of these
   hold:
   - `employeeType` is `hfla-terraform`, the marker
     [#242](https://github.com/hackforla/devops-security/issues/242)'s Terraform sets;
   - `employeeId` holds a Slack member ID (`U…` or `W…`);
   - `extensionAttribute1` is empty and the password hasn't changed since the user was
     created, **or** `extensionAttribute1` is `user-bot:resend`.

   It then sends one request that sets a 20-character password with
   `forceChangePasswordNextSignIn`, and records `user-bot:sent:<time>` in
   `extensionAttribute1`. Then it hands the message to the sender.

Users are processed one at a time: `batchSize` 1 in [host.json](host.json) and
`maximum_instance_count` 1 on the Function App. Graph has no conditional write, so two
invocations handling the same user at once could both reset the password.

### The marker in `extensionAttribute1`

Entra users have no tags, and custom security attributes need a P1 licence the tenant
doesn't have. So the bot records what it did in the user's `extensionAttribute1`:

| Value | Meaning | Acted on? |
|---|---|---|
| empty | never handled | yes, if the password is still the one the user was created with |
| `user-bot:sent:<time>` | password set and handed to the sender | no |
| `user-bot:send-failed:<time>` | password set but not delivered | no |
| `user-bot:resend` | set by hand to ask for a new password | yes |
| anything else | not the bot's | no |

The marker is what stops the bot acting twice. Its own reset produces another `updated`
notification, and by then the marker says `sent`. **Nothing else may use
`extensionAttribute1`**, and #242's Terraform must not manage it.

### When a send fails

The password has changed and nobody has it. The bot records `user-bot:send-failed:<time>`
and does **not** retry by itself. Writing the marker raises another notification, so
retrying automatically would loop for as long as the sender is broken.

To retry, or to give anyone a fresh password, set the marker by hand. The change raises a
notification, and the bot sets a new password and sends it:

```bash
az rest --method patch --url "https://graph.microsoft.com/v1.0/users/<upn>" \
  --headers Content-Type=application/json \
  --body '{"onPremisesExtensionAttributes":{"extensionAttribute1":"user-bot:resend"}}'
```

Other failures are thrown, so the queue retries the message: reading the user, setting the
password, and getting a sender, which from #245 means reading the Slack token. A sender
failure happens before the password is touched. After 5 attempts, one minute apart, the
message moves to `user-bot-notifications-poison`.

## Permissions

The Function runs as the user-assigned identity `user-bot`:

| Where | What | Why |
|---|---|---|
| Microsoft Graph | `User.ReadWrite.All` (application) | read users; set the password and the marker in one request |
| Entra directory role | **User Administrator**, tenant-wide | Graph refuses an app-only password reset without it. Assigned by hand (below). |
| Storage account `hflauserbot` | Storage Blob Data Owner, Storage Queue Data Contributor | the Functions host's own storage, the deployment package, the queue |
| Key Vault `hfla-user-bot` | Key Vault Secrets User | reads `graph-client-state` |
| Application Insights `user-bot` | Monitoring Metrics Publisher | sends logs; it accepts only Entra-authenticated telemetry |

The Function App must have **no** plain `AzureWebJobsStorage` app setting, only the
`AzureWebJobsStorage__*` ones. If one appears, the host signs storage requests with a key
the account refuses, and reports `Unable to access AzureWebJobsStorage`. That's why
Terraform builds the app with `azapi` rather than azurerm's Flex Consumption resource,
which always adds one; the comment on the resource in `terraform/azure-user-bot.tf`
explains.

**Neither Graph permission is scoped to the bot's own users.** User Administrator can
reset the password of any non-admin user in the tenant. The check in code
(`employeeType = hfla-terraform`) is the only thing scoping it. On AWS, IAM enforces the
same check as well. The Entra way to enforce it is a restricted-management
administrative unit, which needs Entra ID P1.

The deploy workflow logs in as `user-bot-deploy`, which trusts `main` of this repo only
and holds Website Contributor on the Function App alone.

## Hand steps

Four things are done by hand, because neither CI identity can do them. Run in Git Bash
with `export MSYS_NO_PATHCONV=1`.

1. **Before the first apply, register the resource providers.** The plan identity is
   Reader, and `azurerm` is told not to register them (`terraform/backend.tf`).

   ```bash
   for p in Microsoft.Storage Microsoft.Insights Microsoft.OperationalInsights; do az provider register -n $p; done
   ```

2. **After the apply, assign User Administrator to the Function's identity.** This needs a
   Global Administrator. `fe930be7-5e62-47db-91af-98c3a49a38b1` is User Administrator's
   built-in template ID. The principal ID is Terraform's `azure_user_bot_principal_id`
   output.

   ```bash
   az rest --method post --url https://graph.microsoft.com/v1.0/roleManagement/directory/roleAssignments \
     --headers Content-Type=application/json \
     --body '{"roleDefinitionId":"fe930be7-5e62-47db-91af-98c3a49a38b1","principalId":"<principal id>","directoryScopeId":"/"}'
   ```

3. **Set the `graph-client-state` secret.** At least 32 characters; Graph allows up to 128.
   Subscription Owner gives no access to vault data, so grant yourself Key Vault Secrets
   Officer on the vault first, and remove the grant afterwards.

   ```bash
   az keyvault secret set --vault-name hfla-user-bot -n graph-client-state --value "$(openssl rand -hex 32)" --query id
   ```

   Changing it later breaks the Graph subscription until that is recreated with the new
   value (#244).

4. **Set the deploy workflow's variable**, from Terraform's
   `azure_user_bot_deploy_client_id` output. Then run the deploy workflow once from `main`
   (`gh workflow run azure-user-bot-deploy.yml`), because the Function App starts empty.

   ```bash
   gh variable set AZURE_CLIENT_ID_USER_BOT_DEPLOY -R hackforla/devops-security --body "<client id>"
   ```

## Testing

Unit tests fake every Graph, Key Vault and Slack call:

```bash
npm ci && npm run typecheck && npm test && npm run package
```

They need Node 24 (`.nvmrc`). They also cover the rule the Lambda's tests cover: the
password must never appear in a log line, on any path.

### End to end, before #244

Create a throwaway user the way #242's Terraform will, using your own Slack member ID.
Then post a hand-built notification for it:

```bash
UPN=user-bot-test@civictechstructure.onmicrosoft.com
ID=$(az ad user create --display-name "user-bot test" --user-principal-name $UPN \
  --password "$(openssl rand -base64 24)" --query id -o tsv)
az rest --method patch --url "https://graph.microsoft.com/v1.0/users/$ID" --headers Content-Type=application/json \
  --body '{"employeeType":"hfla-terraform","employeeId":"<your Slack member ID>"}'

STATE=$(az keyvault secret show --vault-name hfla-user-bot -n graph-client-state --query value -o tsv)
curl -s -o /dev/null -w '%{http_code}\n' -X POST "https://<host>/api/notifications" \
  -H 'Content-Type: application/json' \
  -d "{\"value\":[{\"changeType\":\"updated\",\"clientState\":\"$STATE\",\"resourceData\":{\"id\":\"$ID\"}}]}"
```

Expect `202`. Then expect, in Application Insights (`traces`, resource `user-bot`):

- one line `Temporary password set and message handed to the sender` with no password in it;
- `extensionAttribute1` reading `user-bot:sent:…`;
- a second identical `curl` logging `Skipping … already-handled`;
- signing in as the user asking for a new password.

Delete the user afterwards: `az ad user delete --id $ID`.

`curl -w` fails in some Git Bash installs with `curl: (43)`. Drop `-o /dev/null -w …` and
check the logs instead.

## Logs

Application Insights `user-bot`, backed by the Log Analytics workspace `user-bot` (90
days). Every line is JSON with `level` and `message`, plus `userId`, `userPrincipalName`
and `reason` where they apply. Sampling is off in `host.json` so no line is dropped.
