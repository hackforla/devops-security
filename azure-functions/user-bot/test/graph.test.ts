import { describe, expect, it, vi } from "vitest";

import { FetchGraphClient, GRAPH_BASE_URL, GraphRequestError } from "../src/graph";
import { TEST_PASSWORD, TEST_USER_ID } from "./helpers";

function client(response: Response | Error) {
  const fetchFn = vi.fn(async (_url: string, _init: RequestInit) => {
    if (response instanceof Error) {
      throw response;
    }
    return response;
  });
  return { graph: new FetchGraphClient(async () => "token", fetchFn), fetchFn };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("getUser", () => {
  it("selects the fields the bot reads, with a bearer token", async () => {
    const { graph, fetchFn } = client(json(200, { id: TEST_USER_ID, userPrincipalName: "a@b" }));

    expect(await graph.getUser(TEST_USER_ID)).toEqual({ id: TEST_USER_ID, userPrincipalName: "a@b" });
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe(
      `${GRAPH_BASE_URL}/users/${TEST_USER_ID}?$select=id,userPrincipalName,employeeType,employeeId,createdDateTime,lastPasswordChangeDateTime,onPremisesExtensionAttributes`,
    );
    expect(init.headers).toMatchObject({ Authorization: "Bearer token" });
  });

  it("returns null for a user that does not exist", async () => {
    expect(await client(json(404, { error: { code: "Request_ResourceNotFound" } })).graph.getUser(TEST_USER_ID)).toBeNull();
  });

  it("reports the status and Graph's error code", async () => {
    await expect(
      client(json(403, { error: { code: "Authorization_RequestDenied", message: "x" } })).graph.getUser(TEST_USER_ID),
    ).rejects.toEqual(new GraphRequestError(403, "Authorization_RequestDenied"));
  });

  it("refuses an ID that is not an object ID, before any request", async () => {
    const { graph, fetchFn } = client(json(200, {}));
    await expect(graph.getUser("me/../users")).rejects.toThrow(RangeError);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("subscriptions", () => {
  const SUB_ID = "aaaaaaaa-1111-4222-8333-444444444444";

  it("follows nextLink across pages", async () => {
    const fetchFn = vi
      .fn(async (_url: string, _init: RequestInit) => json(200, {}))
      .mockResolvedValueOnce(json(200, { value: [{ id: "a" }], "@odata.nextLink": `${GRAPH_BASE_URL}/subscriptions?$skiptoken=x` }))
      .mockResolvedValueOnce(json(200, { value: [{ id: "b" }] }));
    const graph = new FetchGraphClient(async () => "token", fetchFn);

    expect((await graph.listSubscriptions()).map((s) => s.id)).toEqual(["a", "b"]);
    expect(fetchFn.mock.calls[1]![0]).toBe(`${GRAPH_BASE_URL}/subscriptions?$skiptoken=x`);
  });

  it("refuses to follow a nextLink away from Graph", async () => {
    const { graph } = client(json(200, { value: [], "@odata.nextLink": "https://evil.example/steal" }));
    await expect(graph.listSubscriptions()).rejects.toEqual(new GraphRequestError(0, "unexpected-next-link"));
  });

  it("creates with a POST and keeps the request body out of errors", async () => {
    const { graph, fetchFn } = client(json(400, { error: { code: "ValidationError", message: "clientState=secret" } }));
    const error = await graph
      .createSubscription({
        resource: "users",
        changeType: "updated",
        notificationUrl: "https://h/api/notifications",
        lifecycleNotificationUrl: "https://h/api/lifecycle",
        clientState: "secret",
        expirationDateTime: "2027-01-01T00:00:00Z",
      })
      .catch((e: unknown) => e);
    expect(fetchFn.mock.calls[0]![1].method).toBe("POST");
    expect(error).toEqual(new GraphRequestError(400, "ValidationError"));
    expect(String(error)).not.toContain("secret");
  });

  it("renews with a PATCH of the expiry only", async () => {
    const { graph, fetchFn } = client(json(200, { id: SUB_ID, expirationDateTime: "2027-01-01T00:00:00Z" }));
    expect((await graph.renewSubscription(SUB_ID, "2027-01-01T00:00:00Z"))?.id).toBe(SUB_ID);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe(`${GRAPH_BASE_URL}/subscriptions/${SUB_ID}`);
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual({ expirationDateTime: "2027-01-01T00:00:00Z" });
  });

  it("returns null when renewing a subscription that no longer exists", async () => {
    const { graph } = client(json(404, { error: { code: "ResourceNotFound" } }));
    expect(await graph.renewSubscription(SUB_ID, "2027-01-01T00:00:00Z")).toBeNull();
  });

  it("deletes with a DELETE, and treats an already-gone subscription as deleted", async () => {
    const ok = client(new Response(null, { status: 204 }));
    await ok.graph.deleteSubscription(SUB_ID);
    expect(ok.fetchFn.mock.calls[0]![1].method).toBe("DELETE");
    await expect(client(json(404, {})).graph.deleteSubscription(SUB_ID)).resolves.toBeUndefined();
    await expect(client(json(403, { error: { code: "Forbidden" } })).graph.deleteSubscription(SUB_ID)).rejects.toEqual(
      new GraphRequestError(403, "Forbidden"),
    );
  });

  it("refuses a subscription ID that is not a GUID", async () => {
    const { graph, fetchFn } = client(json(200, {}));
    await expect(graph.renewSubscription("../users", "x")).rejects.toThrow(RangeError);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("updateUser", () => {
  it("sends a PATCH with the update as JSON", async () => {
    const { graph, fetchFn } = client(new Response(null, { status: 204 }));
    const update = { passwordProfile: { password: TEST_PASSWORD, forceChangePasswordNextSignIn: true } };

    await graph.updateUser(TEST_USER_ID, update);

    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe(`${GRAPH_BASE_URL}/users/${TEST_USER_ID}`);
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual(update);
  });

  it("keeps Graph's error message, and so any echo of the request, out of the error", async () => {
    const { graph } = client(
      json(400, { error: { code: "Request_BadRequest", message: `bad password ${TEST_PASSWORD}` } }),
    );
    const error = await graph.updateUser(TEST_USER_ID, {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GraphRequestError);
    expect(String(error)).not.toContain(TEST_PASSWORD);
  });

  it("drops a network error's cause", async () => {
    const cause = new Error(`socket ${TEST_PASSWORD}`);
    const error = await client(cause).graph.updateUser(TEST_USER_ID, {}).catch((e: unknown) => e);
    expect(error).toEqual(new GraphRequestError(0, "request-failed"));
    expect((error as Error).cause).toBeUndefined();
  });
});
