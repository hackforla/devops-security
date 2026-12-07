import { app, type HttpRequest, type InvocationContext, output } from "@azure/functions";
import { ManagedIdentityCredential } from "@azure/identity";
import { SecretClient } from "@azure/keyvault-secrets";

import { CLIENT_STATE_SECRET_NAME, createClientStateLoader } from "./client-state";
import { FetchGraphClient, GRAPH_SCOPE, OBJECT_ID_PATTERN } from "./graph";
import { handleLifecycle } from "./lifecycle";
import { createContextLogger } from "./logger";
import { handleNotifications } from "./notifications";
import { createUserProcessor, RecentlyHandled } from "./process-user";
import { type Logger, SlackMessageSender } from "./shared";
import { createSlackTokenLoader, SLACK_TOKEN_SECRET_NAME } from "./slack-token";
import { createSubscriptionKeeper, subscriptionUrls } from "./subscription";

// Wires the handlers to Azure Functions. The first two settings are set by
// terraform/azure-user-bot.tf, the third by the platform.
//   AZURE_CLIENT_ID: the user-assigned identity to get Graph and Key Vault tokens as.
//   KEY_VAULT_URL: the vault holding graph-client-state and slack-bot-token.
//   WEBSITE_HOSTNAME: this app's hostname, for the URLs the Graph subscription names.

// Must match azurerm_storage_queue.user_bot_notifications.
const QUEUE_NAME = "user-bot-notifications";
// The host's own storage connection (AzureWebJobsStorage__* app settings), which is
// the account the queue is in.
const STORAGE_CONNECTION = "AzureWebJobsStorage";

const credential = new ManagedIdentityCredential({ clientId: process.env.AZURE_CLIENT_ID ?? "" });

// Created on first use, not at import, so a missing setting is logged by the invocation
// that needed it instead of stopping the host from loading the functions at all.
let secretClient: SecretClient | undefined;
function vault(): SecretClient {
  const vaultUrl = process.env.KEY_VAULT_URL;
  if (!vaultUrl) {
    throw new Error("KEY_VAULT_URL is not set");
  }
  secretClient ??= new SecretClient(vaultUrl, credential);
  return secretClient;
}

const clientState = createClientStateLoader(async () => {
  const secret = await vault().getSecret(CLIENT_STATE_SECRET_NAME);
  return { value: secret.value, version: secret.properties.version };
});
// Notifications are checked against the cached value; see client-state.ts.
const loadClientState = clientState.load;

// Read before any password is touched: see getSender in process-user.ts.
const loadSlackToken = createSlackTokenLoader(async () => (await vault().getSecret(SLACK_TOKEN_SECRET_NAME)).value);

const graph = new FetchGraphClient(async () => {
  const token = await credential.getToken(GRAPH_SCOPE);
  return token.token;
});

// Lives for the whole instance, unlike the per-invocation processor: see RecentlyHandled.
const recentlyHandled = new RecentlyHandled();

const notificationQueue = output.storageQueue({ queueName: QUEUE_NAME, connection: STORAGE_CONNECTION });

function subscriptionKeeper(logger: Logger) {
  return createSubscriptionKeeper({
    graph,
    loadClientState: clientState.loadFresh,
    urls: () => subscriptionUrls(process.env.WEBSITE_HOSTNAME),
    logger,
  });
}

// Anonymous: Microsoft Graph cannot send a function key unless it is put in the
// notification URL, and clientState already proves who sent a notification. A forged
// request that got past it could only make the queue function re-check a user, which
// acts only on users that qualify anyway.
app.http("notifications", {
  methods: ["POST"],
  authLevel: "anonymous",
  extraOutputs: [notificationQueue],
  handler: async (request: HttpRequest, context: InvocationContext) => {
    const result = await handleNotifications(
      { validationToken: request.query.get("validationToken"), body: await request.text() },
      { loadClientState, logger: createContextLogger(context) },
    );
    if (result.userIds.length > 0) {
      context.extraOutputs.set(
        notificationQueue,
        result.userIds.map((userId) => ({ userId })),
      );
    }
    return {
      status: result.status,
      body: result.body,
      headers: result.contentType ? { "Content-Type": result.contentType } : undefined,
    };
  },
});

// Events about the subscription itself (see lifecycle.ts). Anonymous for the same reason
// as notifications.
app.http("lifecycle", {
  methods: ["POST"],
  authLevel: "anonymous",
  handler: async (request: HttpRequest, context: InvocationContext) => {
    const logger = createContextLogger(context);
    const keeper = subscriptionKeeper(logger);
    const result = await handleLifecycle(
      { validationToken: request.query.get("validationToken"), body: await request.text() },
      { loadClientState, renew: keeper.renew, ensure: keeper.ensure, logger },
    );
    return {
      status: result.status,
      body: result.body,
      headers: result.contentType ? { "Content-Type": result.contentType } : undefined,
    };
  },
});

// Creates or renews the Graph subscription every 3 hours, on the hour (UTC). A run that
// fails logs an error and no heartbeat; the heartbeat alert fires after two in a row.
// Not run at startup: on Flex Consumption that would mean every scale-out. To run it
// now, see README.md.
app.timer("renew-subscription", {
  schedule: "0 0 */3 * * *",
  runOnStartup: false,
  handler: async (_timer: unknown, context: InvocationContext) => {
    await subscriptionKeeper(createContextLogger(context)).ensure();
  },
});

// One message at a time on one instance (host.json and the Function App's
// maximum_instance_count): see the comment on maximum_instance_count in Terraform. A
// thrown error makes the queue retry the message; after maxDequeueCount it moves to
// user-bot-notifications-poison.
app.storageQueue("process-user", {
  queueName: QUEUE_NAME,
  connection: STORAGE_CONNECTION,
  handler: async (message: unknown, context: InvocationContext) => {
    const logger = createContextLogger(context);
    const userId = (message as { userId?: unknown } | null)?.userId;
    if (typeof userId !== "string" || !OBJECT_ID_PATTERN.test(userId)) {
      // Not retried: a malformed message stays malformed.
      logger.error("Dropped a queue message without a valid user ID");
      return;
    }

    // A missing or bad token makes getSender throw before the password is touched, and
    // the queue retries the message (README.md, "The Slack token").
    const processUser = createUserProcessor({
      graph,
      getSender: async () => new SlackMessageSender(await loadSlackToken()),
      logger,
      recentlyHandled,
    });
    await processUser(userId);
  },
});
