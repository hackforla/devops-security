import { describe, expect, it, vi } from "vitest";

import { handleLifecycle } from "../src/lifecycle";
import { captureLogger, TEST_CLIENT_STATE } from "./helpers";

const SUB_ID = "aaaaaaaa-1111-4222-8333-444444444444";

function event(lifecycleEvent: string, overrides: Record<string, unknown> = {}) {
  return { subscriptionId: SUB_ID, clientState: TEST_CLIENT_STATE, lifecycleEvent, ...overrides };
}

function setup(failWith?: Error) {
  const logger = captureLogger();
  const renew = vi.fn(async () => {
    if (failWith) throw failWith;
  });
  const ensure = vi.fn(async () => {
    if (failWith) throw failWith;
  });
  const run = (body: unknown, validationToken: string | null = null, loadClientState = async () => TEST_CLIENT_STATE) =>
    handleLifecycle(
      { validationToken, body: typeof body === "string" ? body : JSON.stringify(body) },
      { loadClientState, renew, ensure, logger },
    );
  return { run, renew, ensure, logger };
}

describe("handleLifecycle", () => {
  it("echoes the validation token", async () => {
    expect(await setup().run("", "token-1")).toEqual({ status: 200, body: "token-1", contentType: "text/plain" });
  });

  it("renews on reauthorizationRequired", async () => {
    const { run, renew, ensure } = setup();
    expect(await run({ value: [event("reauthorizationRequired")] })).toEqual({ status: 202 });
    expect(renew).toHaveBeenCalledWith(SUB_ID);
    expect(ensure).not.toHaveBeenCalled();
  });

  it("recreates on subscriptionRemoved", async () => {
    const { run, ensure } = setup();
    await run({ value: [event("subscriptionRemoved")] });
    expect(ensure).toHaveBeenCalledOnce();
  });

  it("logs an error on missed", async () => {
    const { run, renew, ensure, logger } = setup();
    await run({ value: [event("missed")] });
    expect(renew).not.toHaveBeenCalled();
    expect(ensure).not.toHaveBeenCalled();
    expect(logger.lines.some((l) => l.level === "error" && l.message.includes("missed"))).toBe(true);
  });

  it("ignores notifications with the wrong clientState", async () => {
    const { run, renew, ensure } = setup();
    expect(await run({ value: [event("subscriptionRemoved", { clientState: "x".repeat(64) })] })).toEqual({
      status: 202,
    });
    expect(renew).not.toHaveBeenCalled();
    expect(ensure).not.toHaveBeenCalled();
  });

  it("still answers 202 when the action fails", async () => {
    const { run } = setup(new Error("graph down"));
    expect(await run({ value: [event("reauthorizationRequired")] })).toEqual({ status: 202 });
  });

  it("answers 400 to a body that is not a notification, and 503 when clientState is unreadable", async () => {
    const { run } = setup();
    expect((await run("nope")).status).toBe(400);
    expect(
      (
        await run({ value: [event("missed")] }, null, async () => {
          throw new Error("vault");
        })
      ).status,
    ).toBe(503);
  });
});
