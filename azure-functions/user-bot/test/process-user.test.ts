import { describe, expect, it, vi } from "vitest";

import { buildWelcomeMessage } from "../src/message";
import {
  createUserProcessor,
  RecentlyHandled,
  RESEND_MARKER,
  sendFailedMarker,
  sentMarker,
  type Dependencies,
} from "../src/process-user";
import type { DirectMessage, MessageSender } from "../src/shared";
import {
  captureLogger,
  fakeGraph,
  newUser,
  TEST_PASSWORD,
  TEST_SLACK_ID,
  TEST_UPN,
  TEST_USER_ID,
} from "./helpers";
import type { GraphUser } from "../src/graph";

const NOW = new Date("2026-12-07T10:00:20Z");

function setup(user: GraphUser | null = newUser(), sendFails = false, recentlyHandled = new RecentlyHandled()) {
  const graph = fakeGraph(user);
  const sent: DirectMessage[] = [];
  const sender: MessageSender = {
    send: vi.fn(async (message) => {
      if (sendFails) {
        throw new Error("slack down");
      }
      sent.push(message);
    }),
  };
  const getSender = vi.fn(async () => sender);
  const logger = captureLogger();
  const deps: Dependencies = {
    graph,
    getSender,
    logger,
    recentlyHandled,
    generatePassword: () => TEST_PASSWORD,
    now: () => NOW,
  };
  return { process: createUserProcessor(deps), graph, sent, getSender, logger, deps };
}

describe("a new user", () => {
  it("sets the password and the marker in one request, then hands over the message", async () => {
    const { process, graph, sent } = setup();

    const result = await process(TEST_USER_ID);

    expect(result).toEqual({ outcome: "sent", userId: TEST_USER_ID, reason: "new-user" });
    expect(graph.updates).toEqual([
      {
        passwordProfile: { password: TEST_PASSWORD, forceChangePasswordNextSignIn: true },
        onPremisesExtensionAttributes: { extensionAttribute1: sentMarker(NOW) },
      },
    ]);
    expect(sent).toEqual([
      { slackId: TEST_SLACK_ID, userName: TEST_UPN, text: buildWelcomeMessage(TEST_UPN, TEST_PASSWORD) },
    ]);
  });

  it("skips the notification its own reset produces, without reading the user again", async () => {
    const { process, graph, sent } = setup();
    const getUser = vi.spyOn(graph, "getUser");

    await process(TEST_USER_ID);
    const second = await process(TEST_USER_ID);

    expect(second).toEqual({ outcome: "skipped", reason: "recently-handled", userId: TEST_USER_ID });
    expect(getUser).toHaveBeenCalledTimes(1);
    expect(graph.updates).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it("skips on the marker once the memory has gone, e.g. after a restart", async () => {
    const first = setup();
    await first.process(TEST_USER_ID);

    const restarted = createUserProcessor({ ...first.deps, recentlyHandled: new RecentlyHandled() });
    expect(await restarted(TEST_USER_ID)).toEqual({ outcome: "skipped", reason: "already-handled", userId: TEST_USER_ID });
    expect(first.graph.updates).toHaveLength(1);
  });

  it("does not reset twice when a read straight after its write is stale (Entra replication)", async () => {
    // Graph keeps returning the user as it was before the bot's write.
    const { process, graph, sent } = setup();
    const stale = newUser();
    graph.getUser = async () => structuredClone(stale);

    await process(TEST_USER_ID);
    const second = await process(TEST_USER_ID);

    expect(second.outcome).toBe("skipped");
    expect(graph.updates).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it("matches user IDs case-insensitively", async () => {
    const { process, graph } = setup();
    await process(TEST_USER_ID);
    expect((await process(TEST_USER_ID.toUpperCase())).outcome).toBe("skipped");
    expect(graph.updates).toHaveLength(1);
  });

  it("accepts a password change a few seconds after creation", async () => {
    const { process } = setup(newUser({ lastPasswordChangeDateTime: "2026-12-07T10:00:45Z" }));
    expect((await process(TEST_USER_ID)).outcome).toBe("sent");
  });
});

describe("users it leaves alone", () => {
  const cases: [string, GraphUser | null, string][] = [
    ["deleted before it ran", null, "user-not-found"],
    ["not created by Terraform", newUser({ employeeType: null }), "not-managed-by-terraform"],
    ["with another employeeType", newUser({ employeeType: "contractor" }), "not-managed-by-terraform"],
    ["without a Slack ID", newUser({ employeeId: null }), "no-slack-id"],
    ["with an invalid Slack ID", newUser({ employeeId: "@new.member" }), "invalid-slack-id"],
    [
      "already sent",
      newUser({ onPremisesExtensionAttributes: { extensionAttribute1: sentMarker(NOW) } }),
      "already-handled",
    ],
    [
      "whose send failed",
      newUser({ onPremisesExtensionAttributes: { extensionAttribute1: sendFailedMarker(NOW) } }),
      "already-handled",
    ],
    [
      "with something else in the attribute",
      newUser({ onPremisesExtensionAttributes: { extensionAttribute1: "used-by-someone" } }),
      "already-handled",
    ],
    [
      "whose password changed after creation",
      newUser({ lastPasswordChangeDateTime: "2026-12-08T09:00:00Z" }),
      "password-already-changed",
    ],
    ["with no password timestamps", newUser({ lastPasswordChangeDateTime: null }), "password-already-changed"],
  ];

  it.each(cases)("a user %s", async (_name, user, reason) => {
    const { process, graph, sent, getSender } = setup(user);

    const result = await process(TEST_USER_ID);

    expect(result).toEqual({ outcome: "skipped", reason, userId: TEST_USER_ID });
    expect(graph.updates).toHaveLength(0);
    expect(getSender).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });
});

describe("the resend marker", () => {
  it("sets a new password even though the old one changed since creation", async () => {
    const { process, graph, sent } = setup(
      newUser({
        lastPasswordChangeDateTime: "2026-12-08T09:00:00Z",
        onPremisesExtensionAttributes: { extensionAttribute1: RESEND_MARKER },
      }),
    );

    const result = await process(TEST_USER_ID);

    expect(result).toEqual({ outcome: "sent", userId: TEST_USER_ID, reason: "resend" });
    expect(graph.user()?.onPremisesExtensionAttributes?.extensionAttribute1).toBe(sentMarker(NOW));
    expect(sent).toHaveLength(1);
  });
});

describe("failures", () => {
  it("leaves the password alone when no sender is available", async () => {
    const { process, graph, getSender } = setup();
    getSender.mockRejectedValueOnce(new Error("no token"));

    await expect(process(TEST_USER_ID)).rejects.toThrow("No message sender available");
    expect(graph.updates).toHaveLength(0);
  });

  it("throws, so the queue retries, when setting the password fails", async () => {
    const { process, graph, sent } = setup();
    graph.failUpdates = 1;

    await expect(process(TEST_USER_ID)).rejects.toThrow("Setting the password failed");
    expect(sent).toHaveLength(0);
    expect(graph.user()?.onPremisesExtensionAttributes?.extensionAttribute1).toBeNull();
  });

  it("records a failed send on the user and does not retry on its own", async () => {
    const { process, graph } = setup(newUser(), true);

    const result = await process(TEST_USER_ID);

    expect(result).toEqual({ outcome: "send-failed", userId: TEST_USER_ID });
    expect(graph.user()?.onPremisesExtensionAttributes?.extensionAttribute1).toBe(sendFailedMarker(NOW));
    // The notification that marker write produces is skipped, so a broken sender cannot loop.
    expect((await process(TEST_USER_ID)).outcome).toBe("skipped");
  });

  it("propagates a failure to read the user, so the queue retries", async () => {
    const { process, graph } = setup();
    graph.getUser = async () => {
      throw new Error("graph down");
    };

    await expect(process(TEST_USER_ID)).rejects.toThrow("graph down");
  });
});

describe("never logs the password", () => {
  const scenarios: [string, () => ReturnType<typeof setup>, boolean][] = [
    ["on success", () => setup(), false],
    ["when the send fails", () => setup(newUser(), true), false],
    [
      "when the password write fails",
      () => {
        const s = setup();
        s.graph.failUpdates = 1;
        return s;
      },
      true,
    ],
    [
      "when the marker write after a failed send fails",
      () => {
        const s = setup(newUser(), true);
        const update = s.graph.updateUser.bind(s.graph);
        let calls = 0;
        s.graph.updateUser = async (id, u) => {
          if (++calls === 2) {
            throw new Error("update failed");
          }
          return update(id, u);
        };
        return s;
      },
      false,
    ],
  ];

  it.each(scenarios)("%s", async (_name, make, throws) => {
    const s = make();
    const run = s.process(TEST_USER_ID);
    if (throws) {
      await expect(run).rejects.toThrow();
    } else {
      await run;
    }
    expect(s.logger.lines.length).toBeGreaterThan(0);
    expect(s.logger.text()).not.toContain(TEST_PASSWORD);
  });
});

describe("RecentlyHandled", () => {
  it("forgets a user after the TTL", () => {
    let t = 0;
    const recent = new RecentlyHandled(1000, () => t);
    recent.add(TEST_USER_ID);
    t = 999;
    expect(recent.has(TEST_USER_ID)).toBe(true);
    t = 1001;
    expect(recent.has(TEST_USER_ID)).toBe(false);
  });
});
