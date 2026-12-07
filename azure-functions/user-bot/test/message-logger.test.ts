import { describe, expect, it, vi } from "vitest";

import { createContextLogger } from "../src/logger";
import { buildWelcomeMessage, MFA_SETUP_URL, SIGN_IN_URL } from "../src/message";
import { TEST_PASSWORD, TEST_UPN } from "./helpers";

describe("buildWelcomeMessage", () => {
  it("has the sign-in page, the user name and the password in inline code", () => {
    const text = buildWelcomeMessage(TEST_UPN, TEST_PASSWORD);
    expect(text).toContain(SIGN_IN_URL);
    expect(text).toContain(`\`${TEST_UPN}\``);
    expect(text).toContain(`\`${TEST_PASSWORD}\``);
    expect(text).toMatch(/multi-factor/);
    expect(text).toContain(MFA_SETUP_URL);
    expect(text).toMatch(/replace this password/);
  });
});

describe("createContextLogger", () => {
  it("writes JSON lines at the matching level", () => {
    const context = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const logger = createContextLogger(context);

    logger.info("a", { userId: "u" });
    logger.warn("b");
    logger.error("c", { n: 1 });

    expect(JSON.parse(context.log.mock.calls[0]![0] as string)).toEqual({ level: "info", message: "a", userId: "u" });
    expect(JSON.parse(context.warn.mock.calls[0]![0] as string)).toEqual({ level: "warn", message: "b" });
    expect(JSON.parse(context.error.mock.calls[0]![0] as string)).toEqual({ level: "error", message: "c", n: 1 });
  });
});
