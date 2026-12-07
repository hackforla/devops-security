import type { ClientState } from "./client-state";
import { GraphRequestError, type GraphSubscription, type SubscriptionClient } from "./graph";
import type { Logger } from "./shared";

// Keeps the bot subscribed to Microsoft Graph change notifications for users
// (hackforla/devops-security#244). Run every 3 hours by the renew-subscription timer, and
// by the lifecycle route when Graph asks.
//
// A subscription on users lasts at most 41,760 minutes (under 29 days), and Graph sends
// no warning before it lapses: for users, the only lifecycle event is
// reauthorizationRequired. If renewal stops, the bot simply hears nothing. So every
// successful run logs HEARTBEAT_MESSAGE, and an alert in terraform/azure-user-bot.tf
// emails ops@hackforla.org when none has been logged for 6 hours.
//
// Graph never returns a subscription's clientState, so a renewal can't tell whether the
// graph-client-state secret has changed since. The subscription's URLs carry the
// secret's Key Vault version instead (?secretVersion=…), and a subscription carrying an
// old version is deleted and created again with the current value.

export const SUBSCRIPTION_RESOURCE = "users";
export const SUBSCRIPTION_CHANGE_TYPE = "updated";
export const MAX_SUBSCRIPTION_MINUTES = 41_760;
// Requested a little short of the maximum, so clock skew can't push it over.
export const EXPIRY_MARGIN_MINUTES = 5;
export const VERSION_PARAMETER = "secretVersion";

// Must match the query of azurerm_monitor_scheduled_query_rules_alert_v2.user_bot_heartbeat.
export const HEARTBEAT_MESSAGE = "Graph subscription is active";

export interface SubscriptionUrls {
  notificationUrl: string;
  lifecycleNotificationUrl: string;
}

// The URLs without the version. WEBSITE_HOSTNAME is set by the platform on every
// Function App.
export function subscriptionUrls(hostname: string | undefined): SubscriptionUrls {
  if (!hostname) {
    throw new Error("WEBSITE_HOSTNAME is not set");
  }
  return {
    notificationUrl: `https://${hostname}/api/notifications`,
    lifecycleNotificationUrl: `https://${hostname}/api/lifecycle`,
  };
}

function withVersion(url: string, version: string): string {
  return `${url}?${VERSION_PARAMETER}=${encodeURIComponent(version)}`;
}

// The secretVersion a subscription was created with, or null.
export function versionOf(notificationUrl: string): string | null {
  try {
    return new URL(notificationUrl).searchParams.get(VERSION_PARAMETER);
  } catch {
    return null;
  }
}

function withoutQuery(url: string): string {
  const i = url.indexOf("?");
  return i === -1 ? url : url.slice(0, i);
}

export interface SubscriptionDependencies {
  graph: SubscriptionClient;
  // Read fresh from Key Vault, not cached: this is where a changed secret is noticed.
  loadClientState: () => Promise<ClientState>;
  urls: () => SubscriptionUrls;
  logger: Logger;
  now?: () => Date;
}

export type EnsureResult = {
  action: "created" | "renewed" | "recreated";
  id: string;
  expirationDateTime: string;
};

export function expiryFrom(now: Date): string {
  const minutes = MAX_SUBSCRIPTION_MINUTES - EXPIRY_MARGIN_MINUTES;
  return new Date(now.getTime() + minutes * 60_000).toISOString();
}

function errorName(error: unknown): string {
  if (error instanceof GraphRequestError) {
    return `${error.name} ${error.status} ${error.code}`;
  }
  return error instanceof Error ? error.name : "UnknownError";
}

export function createSubscriptionKeeper(deps: SubscriptionDependencies) {
  const { graph, logger } = deps;
  const now = deps.now ?? (() => new Date());

  function heartbeat(result: EnsureResult): EnsureResult {
    logger.info(HEARTBEAT_MESSAGE, { ...result });
    return result;
  }

  // Renews the subscription if there is a current one, recreates it if it carries an old
  // secret version, creates it if there is none. Throws on any failure, after logging
  // it, and logs the heartbeat only on success.
  async function ensure(): Promise<EnsureResult> {
    try {
      const base = deps.urls();
      const clientState = await deps.loadClientState();
      const ours = (await graph.listSubscriptions()).filter(
        (s) =>
          s.resource.toLowerCase() === SUBSCRIPTION_RESOURCE && withoutQuery(s.notificationUrl) === base.notificationUrl,
      );

      if (ours.length > 1) {
        // Graph refuses a second subscription with the same resource and change type, so
        // this should not happen. Handling one is enough to keep notifications coming.
        logger.warn("More than one Graph subscription matches; handling the first", {
          ids: ours.map((s) => s.id),
        });
      }

      let action: EnsureResult["action"] = "created";
      const existing: GraphSubscription | undefined = ours[0];
      if (existing && versionOf(existing.notificationUrl) === clientState.version) {
        const renewed = await graph.renewSubscription(existing.id, expiryFrom(now()));
        if (renewed) {
          return heartbeat({ action: "renewed", id: renewed.id, expirationDateTime: renewed.expirationDateTime });
        }
        // Expired or removed between the list and the renewal.
        logger.warn("The Graph subscription vanished before it could be renewed; creating a new one", {
          id: existing.id,
        });
      } else if (existing) {
        // Graph won't create a second one alongside it, so it goes first. Notifications in
        // the few seconds between are lost; this only happens when the secret changes.
        logger.info("graph-client-state has changed since the subscription was created; recreating it", {
          id: existing.id,
        });
        await graph.deleteSubscription(existing.id);
        action = "recreated";
      }

      const created = await graph.createSubscription({
        resource: SUBSCRIPTION_RESOURCE,
        changeType: SUBSCRIPTION_CHANGE_TYPE,
        notificationUrl: withVersion(base.notificationUrl, clientState.version),
        lifecycleNotificationUrl: withVersion(base.lifecycleNotificationUrl, clientState.version),
        clientState: clientState.value,
        expirationDateTime: expiryFrom(now()),
      });
      return heartbeat({ action, id: created.id, expirationDateTime: created.expirationDateTime });
    } catch (error) {
      logger.error("Could not create or renew the Graph subscription", {
        error: errorName(error),
        detail: error instanceof Error && !(error instanceof GraphRequestError) ? error.message : undefined,
      });
      throw error;
    }
  }

  // For reauthorizationRequired: a renewal also reauthorizes. Falls back to ensure() if
  // the subscription has gone or the renewal fails.
  async function renew(id: string): Promise<EnsureResult> {
    try {
      const renewed = await graph.renewSubscription(id, expiryFrom(now()));
      if (renewed) {
        return heartbeat({ action: "renewed", id: renewed.id, expirationDateTime: renewed.expirationDateTime });
      }
    } catch (error) {
      logger.error("Could not reauthorize the Graph subscription; trying a full check", {
        id,
        error: errorName(error),
      });
    }
    return ensure();
  }

  return { ensure, renew };
}
