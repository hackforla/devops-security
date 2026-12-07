import type { Logger } from "./shared";
import { parseNotifications, sameSecret, validationResponse, type WebhookRequest, type WebhookResponse } from "./webhook";

// Handles what Microsoft Graph posts to the subscription's lifecycleNotificationUrl:
// events about the subscription itself rather than about a user.
//
// For users, Graph documents only reauthorizationRequired. subscriptionRemoved and
// missed are listed for Outlook and Teams resources, but are handled here too in case
// that changes. Nothing depends on them: the 3-hourly renew-subscription timer, and the
// heartbeat alert behind it, are what catch a subscription that has gone.

export interface LifecycleDependencies {
  loadClientState: () => Promise<string>;
  renew: (subscriptionId: string) => Promise<unknown>;
  ensure: () => Promise<unknown>;
  logger: Logger;
}

interface LifecycleNotification {
  clientState?: unknown;
  lifecycleEvent?: unknown;
  subscriptionId?: unknown;
}

export async function handleLifecycle(request: WebhookRequest, deps: LifecycleDependencies): Promise<WebhookResponse> {
  const { logger } = deps;

  const validation = validationResponse(request);
  if (validation) {
    logger.info("Answered a lifecycle validation request");
    return validation;
  }

  const notifications = parseNotifications<LifecycleNotification>(request.body);
  if (notifications === null) {
    logger.warn("Rejected a request that is not a lifecycle notification");
    return { status: 400 };
  }

  let clientState: string;
  try {
    clientState = await deps.loadClientState();
  } catch (error) {
    logger.error("Cannot check clientState on a lifecycle notification; asking Graph to retry", {
      error: error instanceof Error ? error.name : "UnknownError",
      detail: error instanceof Error ? error.message : undefined,
    });
    return { status: 503 };
  }

  for (const notification of notifications) {
    if (!sameSecret(notification.clientState, clientState)) {
      logger.warn("Rejected a lifecycle notification with the wrong clientState");
      continue;
    }

    const event = notification.lifecycleEvent;
    const subscriptionId = typeof notification.subscriptionId === "string" ? notification.subscriptionId : undefined;
    logger.info("Lifecycle notification received", { event, subscriptionId });

    // Failures are logged by the subscription keeper and not retried here. The answer
    // stays 202: the timer is the backstop, and a slow or failing answer only gets the
    // endpoint throttled.
    try {
      if (event === "reauthorizationRequired" && subscriptionId) {
        await deps.renew(subscriptionId);
      } else if (event === "subscriptionRemoved") {
        await deps.ensure();
      } else if (event === "missed") {
        logger.error("Graph reports missed change notifications; a new user may not have been handled", {
          subscriptionId,
        });
      } else {
        logger.warn("Ignored an unknown lifecycle event", { event });
      }
    } catch {
      // Already logged.
    }
  }

  return { status: 202 };
}
