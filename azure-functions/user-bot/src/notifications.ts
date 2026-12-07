import { timingSafeEqual } from "node:crypto";

import { OBJECT_ID_PATTERN } from "./graph";
import type { Logger } from "./shared";

// Handles what Microsoft Graph posts to the endpoint: the validation request it sends
// when a subscription is created, and change notifications for users.
//
// This half does no Graph calls and changes nothing. It checks clientState and returns
// the user IDs to queue, so it answers well within the 3 seconds Graph allows. Graph
// retries a slow or failed delivery for up to 4 hours, and marks an endpoint that is
// often slow as one to drop notifications for. Microsoft recommends exactly this:
// validate, queue, return 202.
//
// Users have no "created" change type, so a new user arrives as "updated", as does
// every later change to them, including the bot's own reset. Telling those apart is the
// queue function's job (process-user.ts), not this one's.

export interface NotificationRequest {
  // From the query string. Present only on the validation request.
  validationToken: string | null;
  body: string;
}

export interface NotificationResponse {
  status: number;
  body?: string;
  contentType?: string;
  // One queue message per ID. Empty unless status is 202.
  userIds: string[];
}

export interface NotificationDependencies {
  loadClientState: () => Promise<string>;
  logger: Logger;
}

interface ChangeNotification {
  clientState?: unknown;
  changeType?: unknown;
  resourceData?: { id?: unknown } | null;
}

// Constant time, so the response time does not reveal how much of a guess was right.
function sameSecret(received: unknown, expected: string): boolean {
  if (typeof received !== "string") {
    return false;
  }
  const a = Buffer.from(received, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function handleNotifications(
  request: NotificationRequest,
  deps: NotificationDependencies,
): Promise<NotificationResponse> {
  const { logger } = deps;

  // Graph sends this once, when the subscription is created or renewed, and expects the
  // token back as plain text within 10 seconds. It carries no clientState.
  if (request.validationToken !== null) {
    logger.info("Answered a subscription validation request");
    return { status: 200, body: request.validationToken, contentType: "text/plain", userIds: [] };
  }

  let notifications: ChangeNotification[];
  try {
    const parsed = JSON.parse(request.body) as { value?: unknown };
    if (!Array.isArray(parsed.value)) {
      throw new TypeError("no value array");
    }
    notifications = parsed.value as ChangeNotification[];
  } catch {
    logger.warn("Rejected a request that is not a change notification");
    return { status: 400, userIds: [] };
  }

  // A failure here is answered with 503 so that Graph retries the delivery, rather than
  // the notifications being dropped while the secret is missing.
  let clientState: string;
  try {
    clientState = await deps.loadClientState();
  } catch (error) {
    logger.error("Cannot check clientState; asking Graph to retry", {
      error: error instanceof Error ? error.name : "UnknownError",
      detail: error instanceof Error ? error.message : undefined,
    });
    return { status: 503, userIds: [] };
  }

  const userIds = new Set<string>();
  let rejected = 0;
  let ignored = 0;

  for (const notification of notifications) {
    if (!sameSecret(notification.clientState, clientState)) {
      rejected++;
      continue;
    }
    const id = notification.resourceData?.id;
    if (notification.changeType !== "updated" || typeof id !== "string" || !OBJECT_ID_PATTERN.test(id)) {
      ignored++;
      continue;
    }
    userIds.add(id.toLowerCase());
  }

  if (rejected > 0) {
    logger.warn("Rejected notifications with the wrong clientState", { rejected });
  }
  logger.info("Queued users from change notifications", {
    queued: userIds.size,
    ignored,
    rejected,
  });

  // 202 even when everything was rejected: a non-2xx answer only makes Graph retry, and
  // a forged request gains nothing from knowing it failed.
  return { status: 202, userIds: [...userIds] };
}
