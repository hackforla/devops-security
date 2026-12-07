import { type GraphClient, GraphRequestError, type GraphUser } from "./graph";
import { buildWelcomeMessage } from "./message";
import { generatePassword as defaultGeneratePassword, type Logger, type MessageSender } from "./shared";

// Decides whether a user from a change notification gets a temporary password, and if
// so sets it and hands the message to the sender. One queue message, one user.

// Only users this repo's Terraform created are acted on (hackforla/devops-security#242
// sets these). The Entra stand-in for the AWS bot's managed-by tag. Unlike there,
// nothing else enforces it: the bot's Graph permission and directory role cover every
// non-admin user in the tenant, so this check is the only thing scoping the bot.
export const MANAGED_EMPLOYEE_TYPE = "hfla-terraform";

// Same pattern as the AWS bot's. Checked because a password must not be reset when it
// cannot be delivered.
export const SLACK_ID_PATTERN = /^[UW][A-Z0-9]{8,}$/;

// The bot's record of what it has done to a user, in extensionAttribute1, written in the
// same request as the password. Entra users have no tags, and custom security
// attributes need a P1 licence the tenant does not have.
//
//   (empty)                    never handled: acted on if the password is still the
//                              one the user was created with
//   user-bot:sent:<time>       password set and handed to the sender: never again
//   user-bot:send-failed:<time> password set but not delivered: never again on its own
//   user-bot:resend            set by hand to ask for a new password: acted on
//
// The marker is what stops the bot acting twice. Its own reset produces another
// "updated" notification for the same user, and by then the marker says sent.
// hackforla/devops-security#242's Terraform must never manage this attribute.
export const MARKER_PREFIX = "user-bot:";
export const RESEND_MARKER = "user-bot:resend";
export const sentMarker = (at: Date) => `${MARKER_PREFIX}sent:${at.toISOString()}`;
export const sendFailedMarker = (at: Date) => `${MARKER_PREFIX}send-failed:${at.toISOString()}`;

// A user created with a password has lastPasswordChangeDateTime at (or a moment after)
// createdDateTime. Later than this means someone has set it since -- the person
// themselves, or an admin -- and the bot leaves a password it did not set alone, unless
// asked with the resend marker.
export const UNCHANGED_PASSWORD_TOLERANCE_MS = 60_000;

// How long a user the bot has just set a password for is skipped without even reading
// them. Entra replicates writes, so a read straight after one can still return the
// user without the marker. Creating a user produces more than one notification, and on
// 2026-12-07 the second, processed a second after the first, read the user unmarked and
// tried a second reset (Entra refused it with 409 Directory_ConcurrencyViolation, by
// luck). The marker remains the durable record; this only covers replication.
export const RECENTLY_HANDLED_MS = 10 * 60_000;

// Users this instance has just handled. It works because there is only ever one
// instance processing one message at a time (maximum_instance_count and host.json), so
// every message for a user reaches the same process. Lost on restart, which is fine:
// by then the marker has replicated.
export class RecentlyHandled {
  private readonly handledAt = new Map<string, number>();

  constructor(
    private readonly ttlMs: number = RECENTLY_HANDLED_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  has(userId: string): boolean {
    this.prune();
    return this.handledAt.has(userId.toLowerCase());
  }

  add(userId: string): void {
    this.prune();
    this.handledAt.set(userId.toLowerCase(), this.now());
  }

  private prune(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [id, at] of this.handledAt) {
      if (at < cutoff) {
        this.handledAt.delete(id);
      }
    }
  }
}

export type SkipReason =
  | "user-not-found"
  | "not-managed-by-terraform"
  | "no-slack-id"
  | "invalid-slack-id"
  | "already-handled"
  | "recently-handled"
  | "password-already-changed";

export type Result =
  | { outcome: "sent"; userId: string; reason: "new-user" | "resend" }
  | { outcome: "send-failed"; userId: string }
  | { outcome: "skipped"; reason: SkipReason; userId: string };

export interface Dependencies {
  graph: GraphClient;
  // Called after every check and before the password is touched. Anything the sender
  // needs that can fail -- from #245, reading the Slack token -- belongs in here, so a
  // failure leaves the user's password as it was.
  getSender: () => Promise<MessageSender>;
  logger: Logger;
  // Shared across invocations, so it must outlive one processor: see RecentlyHandled.
  recentlyHandled: RecentlyHandled;
  generatePassword?: () => string;
  now?: () => Date;
}

function errorName(error: unknown): string {
  if (error instanceof GraphRequestError) {
    return `${error.name} ${error.status} ${error.code}`;
  }
  return error instanceof Error ? error.name : "UnknownError";
}

function passwordUnchangedSinceCreation(user: GraphUser): boolean {
  const created = Date.parse(user.createdDateTime ?? "");
  const changed = Date.parse(user.lastPasswordChangeDateTime ?? "");
  if (Number.isNaN(created) || Number.isNaN(changed)) {
    return false;
  }
  return changed - created <= UNCHANGED_PASSWORD_TOLERANCE_MS;
}

export function createUserProcessor(deps: Dependencies) {
  const { graph, getSender, logger, recentlyHandled } = deps;
  const generatePassword = deps.generatePassword ?? defaultGeneratePassword;
  const now = deps.now ?? (() => new Date());

  function skip(reason: SkipReason, userId: string, userPrincipalName?: string): Result {
    logger.info("Skipping: no password set and no message sent", { reason, userId, userPrincipalName });
    return { outcome: "skipped", reason, userId };
  }

  return async function processUser(userId: string): Promise<Result> {
    if (recentlyHandled.has(userId)) {
      return skip("recently-handled", userId);
    }

    // Errors other than "not found" are thrown, so the queue retries the message.
    let user: GraphUser | null;
    try {
      user = await graph.getUser(userId);
    } catch (error) {
      logger.error("Reading the user from Microsoft Graph failed", { userId, error: errorName(error) });
      throw error;
    }
    if (user === null) {
      return skip("user-not-found", userId);
    }

    const upn = user.userPrincipalName;
    if (user.employeeType !== MANAGED_EMPLOYEE_TYPE) {
      return skip("not-managed-by-terraform", userId, upn);
    }

    const slackId = user.employeeId;
    if (!slackId) {
      return skip("no-slack-id", userId, upn);
    }
    if (!SLACK_ID_PATTERN.test(slackId)) {
      return skip("invalid-slack-id", userId, upn);
    }

    const marker = user.onPremisesExtensionAttributes?.extensionAttribute1 ?? null;
    let reason: "new-user" | "resend";
    if (marker === RESEND_MARKER) {
      reason = "resend";
    } else if (marker) {
      return skip("already-handled", userId, upn);
    } else if (!passwordUnchangedSinceCreation(user)) {
      return skip("password-already-changed", userId, upn);
    } else {
      reason = "new-user";
    }

    let sender: MessageSender;
    try {
      sender = await getSender();
    } catch (error) {
      logger.error("No message sender available; password left unchanged", {
        userId,
        userPrincipalName: upn,
        error: errorName(error),
        detail: error instanceof Error ? error.message : undefined,
      });
      throw new Error(`No message sender available for ${userId}: ${errorName(error)}`);
    }

    const password = generatePassword();

    // One request, so the password and the marker change together: there is no moment
    // when the password is new but the marker still says the user was never handled.
    try {
      await graph.updateUser(userId, {
        passwordProfile: { password, forceChangePasswordNextSignIn: true },
        onPremisesExtensionAttributes: { extensionAttribute1: sentMarker(now()) },
      });
    } catch (error) {
      // Nothing was changed, so there is nothing to deliver. Thrown so the queue retries.
      logger.error("Setting the password failed; no message sent", {
        userId,
        userPrincipalName: upn,
        error: errorName(error),
      });
      throw new Error(`Setting the password failed for ${userId}: ${errorName(error)}`);
    }

    // From here the password has changed, so whatever happens next, this user is done
    // for now.
    recentlyHandled.add(userId);

    try {
      await sender.send({ slackId, userName: upn, text: buildWelcomeMessage(upn, password) });
    } catch (error) {
      // The password has changed and nobody has it. Not retried automatically: a retry
      // would write the marker, which raises another notification, and while the
      // sender is broken that would loop. The marker records the failure instead, and
      // setting it to user-bot:resend by hand asks for another try (README.md).
      logger.error("Password was reset but the message was not sent; set the resend marker to retry", {
        userId,
        userPrincipalName: upn,
        slackId,
        error: errorName(error),
      });
      try {
        await graph.updateUser(userId, {
          onPremisesExtensionAttributes: { extensionAttribute1: sendFailedMarker(now()) },
        });
      } catch (markError) {
        logger.error("Could not record the failed send on the user", {
          userId,
          error: errorName(markError),
        });
      }
      return { outcome: "send-failed", userId };
    }

    // "handed to the sender" rather than "sent": with the stub sender nothing leaves.
    logger.info("Temporary password set and message handed to the sender", {
      userId,
      userPrincipalName: upn,
      slackId,
      reason,
    });
    return { outcome: "sent", userId, reason };
  };
}
