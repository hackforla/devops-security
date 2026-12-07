import { describe, expect, it, vi } from "vitest";

import { ClientStateError } from "../src/client-state";
import { handleNotifications } from "../src/notifications";
import { captureLogger, TEST_CLIENT_STATE, TEST_USER_ID } from "./helpers";

const OTHER_USER_ID = "11111111-2222-4333-8444-555555555555";

function notification(overrides: Record<string, unknown> = {}) {
  return {
    subscriptionId: "sub",
    clientState: TEST_CLIENT_STATE,
    changeType: "updated",
    resource: `Users/${TEST_USER_ID}`,
    resourceData: { "@odata.type": "#Microsoft.Graph.User", id: TEST_USER_ID },
    ...overrides,
  };
}

function run(body: unknown, validationToken: string | null = null, loadClientState = async () => TEST_CLIENT_STATE) {
  const logger = captureLogger();
  const result = handleNotifications(
    { validationToken, body: typeof body === "string" ? body : JSON.stringify(body) },
    { loadClientState: vi.fn(loadClientState), logger },
  );
  return { result, logger };
}

describe("validation request", () => {
  it("echoes the token as plain text and queues nothing", async () => {
    const { result } = run("", "Validation: Testing client application");
    expect(await result).toEqual({
      status: 200,
      body: "Validation: Testing client application",
      contentType: "text/plain",
      userIds: [],
    });
  });
});

describe("change notifications", () => {
  it("queues each user once and answers 202", async () => {
    const { result } = run({
      value: [
        notification(),
        notification(),
        notification({ resourceData: { id: OTHER_USER_ID.toUpperCase() } }),
      ],
    });
    expect(await result).toEqual({ status: 202, userIds: [TEST_USER_ID, OTHER_USER_ID] });
  });

  it("drops notifications with the wrong or missing clientState", async () => {
    const { result, logger } = run({
      value: [
        notification({ clientState: "x".repeat(64) }),
        notification({ clientState: "short" }),
        notification({ clientState: undefined }),
      ],
    });
    expect(await result).toEqual({ status: 202, userIds: [] });
    expect(logger.lines.some((l) => l.fields?.rejected === 3)).toBe(true);
    expect(logger.text()).not.toContain(TEST_CLIENT_STATE);
  });

  it("ignores deletions and IDs that are not object IDs", async () => {
    const { result } = run({
      value: [
        notification({ changeType: "deleted" }),
        notification({ resourceData: { id: "../../me" } }),
        notification({ resourceData: null }),
      ],
    });
    expect(await result).toEqual({ status: 202, userIds: [] });
  });

  it("answers 400 to a body that is not a notification", async () => {
    expect((await run("not json").result).status).toBe(400);
    expect((await run({ hello: 1 }).result).status).toBe(400);
  });

  it("answers 503 so Graph retries when clientState cannot be read", async () => {
    const { result, logger } = run({ value: [notification()] }, null, async () => {
      throw new ClientStateError("the graph-client-state secret is missing");
    });
    expect(await result).toEqual({ status: 503, userIds: [] });
    expect(logger.lines[0]?.level).toBe("error");
  });
});
