import { describe, expect, it, vi } from "vitest";

import { GraphRequestError, type GraphSubscription, type NewSubscription, type SubscriptionClient } from "../src/graph";
import {
  createSubscriptionKeeper,
  expiryFrom,
  HEARTBEAT_MESSAGE,
  subscriptionUrls,
  versionOf,
} from "../src/subscription";
import { captureLogger, TEST_CLIENT_STATE } from "./helpers";

const NOW = new Date("2026-12-07T12:00:00Z");
const BASE = subscriptionUrls("hfla-user-bot.azurewebsites.net");
const V1 = "0123456789abcdef0123456789abcdef";
const V2 = "fedcba9876543210fedcba9876543210";
const OURS_ID = "aaaaaaaa-1111-4222-8333-444444444444";
const OTHER_ID = "bbbbbbbb-1111-4222-8333-444444444444";
const NEW_ID = "cccccccc-1111-4222-8333-444444444444";

const versioned = (url: string, v: string) => `${url}?secretVersion=${v}`;

function subscription(overrides: Partial<GraphSubscription> = {}): GraphSubscription {
  return {
    id: OURS_ID,
    resource: "users",
    changeType: "updated",
    notificationUrl: versioned(BASE.notificationUrl, V1),
    lifecycleNotificationUrl: versioned(BASE.lifecycleNotificationUrl, V1),
    expirationDateTime: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

function fakeGraph(existing: GraphSubscription[]) {
  const created: NewSubscription[] = [];
  const renewed: { id: string; expiry: string }[] = [];
  const deleted: string[] = [];
  const graph: SubscriptionClient = {
    listSubscriptions: vi.fn(async () => existing),
    createSubscription: vi.fn(async (s: NewSubscription) => {
      created.push(s);
      return subscription({ id: NEW_ID, expirationDateTime: s.expirationDateTime });
    }),
    renewSubscription: vi.fn(async (id: string, expiry: string) => {
      renewed.push({ id, expiry });
      return existing.some((s) => s.id === id) ? subscription({ id, expirationDateTime: expiry }) : null;
    }),
    deleteSubscription: vi.fn(async (id: string) => void deleted.push(id)),
  };
  return { graph, created, renewed, deleted };
}

function setup(
  existing: GraphSubscription[],
  overrides: Partial<Parameters<typeof createSubscriptionKeeper>[0]> = {},
  version = V1,
) {
  const fake = fakeGraph(existing);
  const logger = captureLogger();
  const keeper = createSubscriptionKeeper({
    graph: fake.graph,
    loadClientState: async () => ({ value: TEST_CLIENT_STATE, version }),
    urls: () => BASE,
    logger,
    now: () => NOW,
    ...overrides,
  });
  const heartbeats = () => logger.lines.filter((l) => l.message === HEARTBEAT_MESSAGE);
  return { keeper, logger, heartbeats, ...fake };
}

describe("helpers", () => {
  it("expiry is 41,760 minutes ahead, less a 5-minute margin", () => {
    expect(expiryFrom(NOW)).toBe(new Date(NOW.getTime() + 41_755 * 60_000).toISOString());
  });

  it("builds both URLs from the hostname, and refuses to guess without one", () => {
    expect(BASE).toEqual({
      notificationUrl: "https://hfla-user-bot.azurewebsites.net/api/notifications",
      lifecycleNotificationUrl: "https://hfla-user-bot.azurewebsites.net/api/lifecycle",
    });
    expect(() => subscriptionUrls(undefined)).toThrow("WEBSITE_HOSTNAME");
  });

  it("reads the version back from a URL", () => {
    expect(versionOf(versioned(BASE.notificationUrl, V1))).toBe(V1);
    expect(versionOf(BASE.notificationUrl)).toBeNull();
    expect(versionOf("not a url")).toBeNull();
  });
});

describe("ensure", () => {
  it("renews a subscription with the current version and logs the heartbeat", async () => {
    const { keeper, created, renewed, deleted, heartbeats } = setup([subscription()]);

    expect(await keeper.ensure()).toEqual({ action: "renewed", id: OURS_ID, expirationDateTime: expiryFrom(NOW) });
    expect(renewed).toEqual([{ id: OURS_ID, expiry: expiryFrom(NOW) }]);
    expect(created).toHaveLength(0);
    expect(deleted).toHaveLength(0);
    expect(heartbeats()).toHaveLength(1);
  });

  it("creates one when there is none, with clientState and versioned URLs", async () => {
    const { keeper, created, heartbeats } = setup([]);

    expect((await keeper.ensure()).action).toBe("created");
    expect(created).toEqual([
      {
        resource: "users",
        changeType: "updated",
        notificationUrl: versioned(BASE.notificationUrl, V1),
        lifecycleNotificationUrl: versioned(BASE.lifecycleNotificationUrl, V1),
        clientState: TEST_CLIENT_STATE,
        expirationDateTime: expiryFrom(NOW),
      },
    ]);
    expect(heartbeats()).toHaveLength(1);
  });

  it("deletes and recreates a subscription carrying an old secret version", async () => {
    const { keeper, created, renewed, deleted } = setup([subscription()], {}, V2);

    expect(await keeper.ensure()).toMatchObject({ action: "recreated", id: NEW_ID });
    expect(renewed).toHaveLength(0);
    expect(deleted).toEqual([OURS_ID]);
    expect(created[0]?.notificationUrl).toBe(versioned(BASE.notificationUrl, V2));
  });

  it("treats a subscription with no version as old", async () => {
    const { keeper, deleted } = setup([subscription({ notificationUrl: BASE.notificationUrl })]);
    expect((await keeper.ensure()).action).toBe("recreated");
    expect(deleted).toEqual([OURS_ID]);
  });

  it("ignores subscriptions on other resources or URLs", async () => {
    const { keeper, created, renewed, deleted } = setup([
      subscription({ id: OTHER_ID, resource: "groups" }),
      subscription({ id: OTHER_ID, notificationUrl: versioned("https://elsewhere.example/api/notifications", V1) }),
    ]);

    expect((await keeper.ensure()).action).toBe("created");
    expect(renewed).toHaveLength(0);
    expect(deleted).toHaveLength(0);
    expect(created).toHaveLength(1);
  });

  it("matches the resource case-insensitively, as Graph may return Users", async () => {
    const { keeper } = setup([subscription({ resource: "Users" })]);
    expect((await keeper.ensure()).action).toBe("renewed");
  });

  it("creates a new one when ours vanishes between the list and the renewal", async () => {
    const { keeper, graph, created } = setup([subscription()]);
    vi.mocked(graph.renewSubscription).mockResolvedValueOnce(null);

    expect((await keeper.ensure()).action).toBe("created");
    expect(created).toHaveLength(1);
  });

  it("handles the first of several matches and warns", async () => {
    const { keeper, renewed, logger } = setup([subscription(), subscription({ id: OTHER_ID })]);

    await keeper.ensure();

    expect(renewed.map((r) => r.id)).toEqual([OURS_ID]);
    expect(logger.lines.some((l) => l.level === "warn" && l.message.startsWith("More than one"))).toBe(true);
  });

  it.each([
    ["listing", (g: SubscriptionClient) => vi.mocked(g.listSubscriptions).mockRejectedValueOnce(new GraphRequestError(403, "Forbidden"))],
    ["creating", (g: SubscriptionClient) => vi.mocked(g.createSubscription).mockRejectedValueOnce(new GraphRequestError(400, "ValidationError"))],
    ["deleting an old one", (g: SubscriptionClient) => vi.mocked(g.deleteSubscription).mockRejectedValueOnce(new GraphRequestError(403, "Forbidden"))],
  ])("throws and logs no heartbeat when %s fails", async (name, fail) => {
    const { keeper, graph, heartbeats, logger } = setup(name === "listing" || name === "creating" ? [] : [subscription()], {}, V2);
    fail(graph);

    await expect(keeper.ensure()).rejects.toBeInstanceOf(GraphRequestError);
    expect(heartbeats()).toHaveLength(0);
    expect(logger.lines.some((l) => l.level === "error")).toBe(true);
  });

  it("throws and logs no heartbeat when the URLs or the secret can't be had", async () => {
    for (const overrides of [
      { urls: () => subscriptionUrls(undefined) },
      {
        loadClientState: async () => {
          throw new Error("vault");
        },
      },
    ]) {
      const { keeper, heartbeats } = setup([], overrides);
      await expect(keeper.ensure()).rejects.toThrow();
      expect(heartbeats()).toHaveLength(0);
    }
  });

  it("never logs the clientState", async () => {
    const { keeper, logger } = setup([subscription()], {}, V2);
    await keeper.ensure();
    expect(logger.text()).not.toContain(TEST_CLIENT_STATE);
  });
});

describe("renew (reauthorizationRequired)", () => {
  it("renews the named subscription", async () => {
    const { keeper, renewed, heartbeats } = setup([subscription()]);

    expect((await keeper.renew(OURS_ID)).action).toBe("renewed");
    expect(renewed).toEqual([{ id: OURS_ID, expiry: expiryFrom(NOW) }]);
    expect(heartbeats()).toHaveLength(1);
  });

  it("falls back to a full check when the subscription is gone", async () => {
    const { keeper, created } = setup([]);
    expect((await keeper.renew(OURS_ID)).action).toBe("created");
    expect(created).toHaveLength(1);
  });

  it("falls back to a full check when the renewal fails", async () => {
    const { keeper, graph } = setup([subscription()]);
    vi.mocked(graph.renewSubscription).mockRejectedValueOnce(new GraphRequestError(500, "InternalServerError"));
    expect((await keeper.renew(OURS_ID)).action).toBe("renewed");
  });
});
