# Azure user-bot

An Azure Function that gives a new team member's Entra account a temporary password. It
is the Azure counterpart of the [AWS user-bot Lambda](../../lambda/user-bot/README.md),
and was added in [#243](https://github.com/hackforla/devops-security/issues/243).

It DMs the person their sign-in details on Slack, as the same Slack app the AWS bot uses
([#245](https://github.com/hackforla/devops-security/issues/245)).
[#244](https://github.com/hackforla/devops-security/issues/244) added the Graph
subscription that feeds it, and the alert that watches that subscription.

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
   `extensionAttribute1`. Then it DMs the person, at that Slack member ID, the sign-in
   page, their user name and the temporary password. Entra makes them set up MFA as part
   of their first sign-in, so the message only tells them to expect it.

   Before any of that, it reads the Slack token (see [The Slack token](#the-slack-token)).
   **If that fails, it stops and the password is not touched**, so a bad token never leaves
   someone with a password nobody received.

Users are processed one at a time: `batchSize` 1 in [host.json](host.json) and
`maximum_instance_count` 1 on the Function App. Graph has no conditional write, so two
invocations handling the same user at once could both reset the password.

## The Graph subscription

Graph only sends notifications while a **subscription** exists: resource `users`, change
type `updated`, pointing at `/api/notifications`, with `clientState` set to the
`graph-client-state` secret. A subscription on users lasts at most 41,760 minutes (under
29 days), and Graph gives no warning before it lapses. If it lapses, the bot simply hears
nothing.

3. **`renew-subscription`** (timer, every 3 hours on the hour, UTC) lists the app's own
   subscriptions and finds ours by resource and notification URL. It renews it to the
   maximum, or creates it if there is none. The ID isn't stored anywhere. On success it
   logs **`Graph subscription is active`**, the heartbeat the alert watches. On failure it
   logs an error and no heartbeat.
4. **`lifecycle`** (HTTP, `/api/lifecycle`) receives Graph's events about the subscription
   itself. For users Graph documents only `reauthorizationRequired`, which the bot answers
   by renewing. `subscriptionRemoved` (recreate) and `missed` (log an error) are handled
   in case Graph ever sends them, but nothing depends on them: the timer is what notices a
   subscription that has gone.

### The alert

`user-bot-graph-subscription-heartbeat`, a log alert on Application Insights `user-bot`,
checks every hour for a heartbeat in the last 6 hours. If there is none, it emails
**ops@hackforla.org** through the action group `user-bot-alerts`, and emails again when
the heartbeat returns. A 6-hour window normally holds two runs, so one late or failed run
never alerts. Two in a row do, as does a timer that has stopped or a Function App that is
down.

When it fires, look at the `renew-subscription` errors in Application Insights first:

```kusto
traces | where operation_Name == "renew-subscription" | order by timestamp desc
```

### Running the timer now

The timer doesn't run at startup. To run it straight away, for example after a deploy or
to test a fix, call the Functions admin endpoint with the app's master key:

```bash
export MSYS_NO_PATHCONV=1
KEY=$(az functionapp keys list -g user-bot -n hfla-user-bot --query masterKey -o tsv)
curl -s -o /dev/null -D - -X POST "https://hfla-user-bot.azurewebsites.net/admin/functions/renew-subscription" \
  -H "x-functions-key: $KEY" -H 'Content-Type: application/json' -d '{}' | head -1
```

Expect `HTTP/1.1 202 Accepted`, then the heartbeat in the logs. The heartbeat line
carries the subscription's ID, what the run did (`created`, `renewed` or `recreated`),
and the new expiry:

```kusto
traces | where message has "Graph subscription is active" | order by timestamp desc | take 5
```

### Recreating the subscription

Graph never returns a subscription's `clientState`, so a renewal can't tell whether
`graph-client-state` has changed. The subscription's URLs therefore carry the secret's
Key Vault version (`…/api/notifications?secretVersion=<version>`). When the timer finds
a subscription carrying an older version, it deletes it and creates a new one with the
current value, and logs `recreated` in the heartbeat. So, **to recreate the subscription
by hand, set a new value for `graph-client-state`** (README "Hand steps", step 3) and run
the timer. The same is how you rotate the secret.

Until the timer runs, nothing breaks. Notifications are checked against the value the
Function cached when it started, which still matches the old subscription. The only
loss is any notification in the second or two between the delete and the create.

A subscription the timer can't find, for example one created by hand with a different
notification URL, is never touched. It lapses on its own within 29 days.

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

A user the bot has set a password for is then skipped for 10 minutes without even being
read (`reason: recently-handled`). Creating a user produces more than one notification,
and Entra's replication means a read straight after the bot's write can still show the
user unmarked; this stops that read leading to a second reset. It is held in memory,
which works because only one instance ever processes the queue. So if you set
`user-bot:resend` on someone the bot handled in the last 10 minutes, wait out the 10
minutes first, or set it again afterwards.

Other failures are thrown, so the queue retries the message: reading the user, setting the
password, and reading the Slack token. A token failure happens before the password is
touched. After 5 attempts, one minute apart, the message moves to
`user-bot-notifications-poison`, and the user is not tried again by itself: once the
cause is fixed, set `user-bot:resend` on them as above.

## The Slack token

The bot posts as the **same Slack app as the AWS user-bot**, with the same bot token
(`xoxb-…`), so the DMs come from one sender either way. The app needs the `chat:write` bot
scope and its Messages tab turned on; the [AWS bot's README](../../lambda/user-bot/README.md#the-slack-token)
covers the app. Reusing it was decided on #245, over a second Slack app, which would need a
Slack workspace admin to create and install.

The token is the secret **`slack-bot-token`** in Key Vault `hfla-user-bot`, set by hand, so
it never appears in Terraform state or git. The Function reads it on the first new user
after it starts and keeps it. A failed read isn't kept, so the next new user tries again.

**There are two copies of the token**: this one, and the SSM parameter
`/user-bot/slack-bot-token` (us-east-1) the AWS bot reads. **Rotate both together.** To set
or rotate this copy from the SSM one, without the token appearing on screen or in shell
history (Git Bash; needs Key Vault Secrets Officer on the vault, which Subscription Owner
doesn't give, so grant it to yourself first and remove it afterwards):

```bash
T=$(mktemp); chmod 600 "$T"
MSYS_NO_PATHCONV=1 aws ssm get-parameter --region us-east-1 --name /user-bot/slack-bot-token \
  --with-decryption --query Parameter.Value --output text > "$T"
az keyvault secret set --vault-name hfla-user-bot -n slack-bot-token --file "$(cygpath -m "$T")" --encoding utf-8 --query name -o tsv
rm -f "$T"
```

The Function keeps the token for the life of an instance, so a rotated token is picked up
when the instance is next recycled. To pick it up at once, restart the app:
`az functionapp restart -g user-bot -n hfla-user-bot`.

If the token is missing, unreadable, or not a bot token (anything not starting `xoxb-`),
every user the bot would act on is **refused**: the password is left unchanged, an error
naming the secret (never its value) is logged, and the queue retries as above.

## Permissions

The Function runs as the user-assigned identity `user-bot`:

| Where | What | Why |
|---|---|---|
| Microsoft Graph | `User.ReadWrite.All` (application) | read users; set the password and the marker in one request |
| Entra directory role | **User Administrator**, tenant-wide | Graph refuses an app-only password reset without it. Assigned by hand (below). |
| Storage account `hflauserbot` | Storage Blob Data Owner, Storage Queue Data Contributor | the Functions host's own storage, the deployment package, the queue |
| Key Vault `hfla-user-bot` | Key Vault Secrets User | reads `graph-client-state` and `slack-bot-token` |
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

Five things are done by hand, because neither CI identity can do them. Run in Git Bash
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

   Changing it later makes the next `renew-subscription` run recreate the subscription
   with the new value (see [Recreating the subscription](#recreating-the-subscription)).

4. **Set the deploy workflow's variable**, from Terraform's
   `azure_user_bot_deploy_client_id` output. Then run the deploy workflow once from `main`
   (`gh workflow run azure-user-bot-deploy.yml`), because the Function App starts empty.

   ```bash
   gh variable set AZURE_CLIENT_ID_USER_BOT_DEPLOY -R hackforla/devops-security --body "<client id>"
   ```

5. **Set the `slack-bot-token` secret**, as in [The Slack token](#the-slack-token). Until it
   is set, every new user is refused and their password is left alone.

## Testing

Unit tests fake every Graph, Key Vault and Slack call:

```bash
npm ci && npm run typecheck && npm test && npm run package
```

They need Node 24 (`.nvmrc`). They also cover the rule the Lambda's tests cover: the
password must never appear in a log line, on any path.

### End to end

Create a throwaway user the way #242's Terraform will, using **your own** Slack member ID
(Slack profile > ⋮ > Copy member ID). Graph notifies the bot by itself; there is nothing
else to trigger.

```bash
UPN=user-bot-test@civictechstructure.onmicrosoft.com
ID=$(az ad user create --display-name "user-bot test" --user-principal-name $UPN \
  --password "$(openssl rand -base64 24)" --query id -o tsv)
az rest --method patch --url "https://graph.microsoft.com/v1.0/users/$ID" --headers Content-Type=application/json \
  --body '{"employeeType":"hfla-terraform","employeeId":"<your Slack member ID>"}'
```

Expect, within a few minutes:

- a Slack DM from the bot with the sign-in page, `user-bot-test@…` and a temporary password;
- `extensionAttribute1` reading `user-bot:sent:…`;
- in Application Insights (`traces`, resource `user-bot`), `Temporary password set and
  message handed to the sender`, with no password in any line;
- signing in with that password, in a private window, asking for a new one.

Then delete the user, and purge it from the recycle bin:

```bash
az ad user delete --id $ID
az rest --method delete --url "https://graph.microsoft.com/v1.0/directory/deletedItems/$ID"
```

## Logs

Application Insights `user-bot`, backed by the Log Analytics workspace `user-bot` (90
days). Every line is JSON with `level` and `message`, plus `userId`, `userPrincipalName`
and `reason` where they apply. Sampling is off in `host.json` so no line is dropped.
