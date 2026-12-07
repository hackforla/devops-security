import { app, type HttpRequest, type InvocationContext, output } from "@azure/functions";
import { ManagedIdentityCredential } from "@azure/identity";
import { SecretClient } from "@azure/keyvault-secrets";

import { CLIENT_STATE_SECRET_NAME, createClientStateLoader } from "./client-state";
import { FetchGraphClient, GRAPH_SCOPE, OBJECT_ID_PATTERN } from "./graph";
import { createContextLogger } from "./logger";
import { handleNotifications } from "./notifications";
import { createUserProcessor } from "./process-user";
import { StubMessageSender } from "./shared";

// Wires the handlers to Azure Functions. Both settings below are set by
// terraform/azure-user-bot.tf.
//   AZURE_CLIENT_ID: the user-assigned identity to get Graph and Key Vault tokens as.
//   KEY_VAULT_URL: the vault holding graph-client-state.

// Must match azurerm_storage_queue.user_bot_notifications.
const QUEUE_NAME = "user-bot-notifications";
// The host's own storage connection (AzureWebJobsStorage__* app settings), which is
// the account the queue is in.
const STORAGE_CONNECTION = "AzureWebJobsStorage";

const credential = new ManagedIdentityCredential({ clientId: process.env.AZURE_CLIENT_ID ?? "" });

// Created on first use, not at import, so a missing setting is logged by the invocation
// that needed it instead of stopping the host from loading the functions at all.
let secretClient: SecretClient | undefined;
const loadClientState = createClientStateLoader(async () => {
  const vaultUrl = process.env.KEY_VAULT_URL;
  if (!vaultUrl) {
    throw new Error("KEY_VAULT_URL is not set");
  }
  secretClient ??= new SecretClient(vaultUrl, credential);
  return (await secretClient.getSecret(CLIENT_STATE_SECRET_NAME)).value;
});

const graph = new FetchGraphClient(async () => {
  const token = await credential.getToken(GRAPH_SCOPE);
  return token.token;
});

const notificationQueue = output.storageQueue({ queueName: QUEUE_NAME, connection: STORAGE_CONNECTION });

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

    // The stub until hackforla/devops-security#245 connects Slack.
    const processUser = createUserProcessor({
      graph,
      getSender: async () => new StubMessageSender(logger),
      logger,
    });
    await processUser(userId);
  },
});
