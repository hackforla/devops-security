import { describe, expect, it, vi } from "vitest";

import { ClientStateError, createClientStateLoader } from "../src/client-state";
import { TEST_CLIENT_STATE } from "./helpers";

const V1 = "0123456789abcdef0123456789abcdef";
const V2 = "fedcba9876543210fedcba9876543210";

describe("load (cached)", () => {
  it("reads the secret once and caches it", async () => {
    const read = vi.fn(async () => ({ value: TEST_CLIENT_STATE, version: V1 }));
    const loader = createClientStateLoader(read);

    expect(await loader.load()).toBe(TEST_CLIENT_STATE);
    expect(await loader.load()).toBe(TEST_CLIENT_STATE);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "", "placeholder"])("refuses %j without naming its value", async (value) => {
    const error = await createClientStateLoader(async () => ({ value, version: V1 }))
      .load()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ClientStateError);
    if (value) {
      expect((error as Error).message).not.toContain(value);
    }
  });

  it("refuses a secret with no version", async () => {
    await expect(createClientStateLoader(async () => ({ value: TEST_CLIENT_STATE })).load()).rejects.toThrow(
      "no version",
    );
  });

  it("does not cache a failure, so setting the secret takes effect without a restart", async () => {
    const read = vi
      .fn<() => Promise<{ value?: string; version?: string }>>()
      .mockRejectedValueOnce(new Error("403"))
      .mockResolvedValue({ value: TEST_CLIENT_STATE, version: V1 });
    const loader = createClientStateLoader(read);

    await expect(loader.load()).rejects.toThrow(ClientStateError);
    expect(await loader.load()).toBe(TEST_CLIENT_STATE);
  });
});

describe("loadFresh", () => {
  it("reads every time and replaces the cached value", async () => {
    const newValue = "n".repeat(64);
    const read = vi
      .fn<() => Promise<{ value?: string; version?: string }>>()
      .mockResolvedValueOnce({ value: TEST_CLIENT_STATE, version: V1 })
      .mockResolvedValueOnce({ value: newValue, version: V2 });
    const loader = createClientStateLoader(read);

    expect(await loader.load()).toBe(TEST_CLIENT_STATE);
    expect(await loader.loadFresh()).toEqual({ value: newValue, version: V2 });
    expect(await loader.load()).toBe(newValue);
    expect(read).toHaveBeenCalledTimes(2);
  });
});
