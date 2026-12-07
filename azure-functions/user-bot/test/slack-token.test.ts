import { describe, expect, it, vi } from "vitest";

import { createSlackTokenLoader, SlackTokenError } from "../src/slack-token";

const TOKEN = "xoxb-1111-2222-abcdefghijklmnop";

describe("loadSlackToken", () => {
  it("reads the token once and caches it", async () => {
    const read = vi.fn(async () => TOKEN);
    const load = createSlackTokenLoader(read);

    expect(await load()).toBe(TOKEN);
    expect(await load()).toBe(TOKEN);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "", "placeholder-set-by-hand", "xoxp-a-user-token"])(
    "refuses %j without naming its value",
    async (value) => {
      const error = await createSlackTokenLoader(async () => value)().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SlackTokenError);
      expect((error as Error).message).toContain("slack-bot-token");
      if (value) {
        expect((error as Error).message).not.toContain(value);
      }
    },
  );

  it("names a failed read without passing on its message", async () => {
    const cause = new Error(`403 for ${TOKEN}`);
    cause.name = "RestError";
    const error = await createSlackTokenLoader(async () => {
      throw cause;
    })().catch((e: unknown) => e);
    expect(error).toEqual(new SlackTokenError("could not read the slack-bot-token secret: RestError"));
  });

  it("does not cache a failure, so setting the token takes effect without a restart", async () => {
    const read = vi.fn<() => Promise<string | undefined>>().mockResolvedValueOnce(undefined).mockResolvedValue(TOKEN);
    const load = createSlackTokenLoader(read);

    await expect(load()).rejects.toThrow(SlackTokenError);
    expect(await load()).toBe(TOKEN);
  });
});
