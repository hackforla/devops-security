import { describe, expect, it, vi } from "vitest";

import { ClientStateError, createClientStateLoader } from "../src/client-state";
import { TEST_CLIENT_STATE } from "./helpers";

describe("loadClientState", () => {
  it("reads the secret once and caches it", async () => {
    const read = vi.fn(async () => TEST_CLIENT_STATE);
    const load = createClientStateLoader(read);

    expect(await load()).toBe(TEST_CLIENT_STATE);
    expect(await load()).toBe(TEST_CLIENT_STATE);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "", "placeholder"])("refuses %j without naming its value", async (value) => {
    const error = await createClientStateLoader(async () => value)().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ClientStateError);
    if (value) {
      expect((error as Error).message).not.toContain(value);
    }
  });

  it("does not cache a failure, so setting the secret takes effect without a restart", async () => {
    const read = vi.fn<() => Promise<string | undefined>>().mockRejectedValueOnce(new Error("403"));
    read.mockResolvedValue(TEST_CLIENT_STATE);
    const load = createClientStateLoader(read);

    await expect(load()).rejects.toThrow(ClientStateError);
    expect(await load()).toBe(TEST_CLIENT_STATE);
  });
});
