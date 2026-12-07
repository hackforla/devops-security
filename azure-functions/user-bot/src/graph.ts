// The two Microsoft Graph calls the bot makes, over plain fetch. The Graph SDK would
// add a large dependency for two requests.

export const GRAPH_BASE_URL = "https://graph.microsoft.com/v1.0";
export const GRAPH_SCOPE = "https://graph.microsoft.com/.default";

// Entra object IDs are GUIDs. Checked before an ID goes into a URL, because user IDs
// arrive in notifications, which anyone can post to the endpoint.
export const OBJECT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const USER_FIELDS = [
  "id",
  "userPrincipalName",
  "employeeType",
  "employeeId",
  "createdDateTime",
  "lastPasswordChangeDateTime",
  "onPremisesExtensionAttributes",
] as const;

export interface GraphUser {
  id: string;
  userPrincipalName: string;
  employeeType?: string | null;
  employeeId?: string | null;
  createdDateTime?: string | null;
  lastPasswordChangeDateTime?: string | null;
  onPremisesExtensionAttributes?: { extensionAttribute1?: string | null } | null;
}

export interface UserUpdate {
  passwordProfile?: { password: string; forceChangePasswordNextSignIn: boolean };
  onPremisesExtensionAttributes?: { extensionAttribute1: string | null };
}

export interface GraphClient {
  // null when the user does not exist (deleted again before this ran).
  getUser(id: string): Promise<GraphUser | null>;
  updateUser(id: string, update: UserUpdate): Promise<void>;
}

// The fields of a change notification subscription the bot reads. Graph does not return
// clientState on a read, so a subscription's secret can only be set, never checked.
export interface GraphSubscription {
  id: string;
  resource: string;
  changeType: string;
  notificationUrl: string;
  lifecycleNotificationUrl?: string | null;
  expirationDateTime: string;
}

export interface NewSubscription {
  resource: string;
  changeType: string;
  notificationUrl: string;
  lifecycleNotificationUrl: string;
  clientState: string;
  expirationDateTime: string;
}

export interface SubscriptionClient {
  // Every subscription this app has created (app-only calls list only the caller's own).
  listSubscriptions(): Promise<GraphSubscription[]>;
  createSubscription(subscription: NewSubscription): Promise<GraphSubscription>;
  // null when the subscription no longer exists.
  renewSubscription(id: string, expirationDateTime: string): Promise<GraphSubscription | null>;
  // Succeeds if the subscription is already gone.
  deleteSubscription(id: string): Promise<void>;
}

// Carries the HTTP status and Graph's error code only. Graph's error message is left
// out: it is free text, and the request it describes contains a password.
export class GraphRequestError extends Error {
  override name = "GraphRequestError";

  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`Microsoft Graph returned HTTP ${status} (${code})`);
  }
}

type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

async function errorCode(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: { code?: unknown } };
    return typeof body.error?.code === "string" ? body.error.code : "unknown";
  } catch {
    return "unknown";
  }
}

export class FetchGraphClient implements GraphClient, SubscriptionClient {
  constructor(
    private readonly getToken: () => Promise<string>,
    private readonly fetchFn: FetchFn = (input, init) => fetch(input, init),
  ) {}

  private url(id: string): string {
    if (!OBJECT_ID_PATTERN.test(id)) {
      throw new RangeError("not an Entra object ID");
    }
    return `${GRAPH_BASE_URL}/users/${id}`;
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    const token = await this.getToken();
    try {
      return await this.fetchFn(url, {
        ...init,
        headers: { ...init.headers, Authorization: `Bearer ${token}` },
      });
    } catch {
      // The underlying error is dropped: its cause can carry the request.
      throw new GraphRequestError(0, "request-failed");
    }
  }

  async getUser(id: string): Promise<GraphUser | null> {
    const response = await this.request(`${this.url(id)}?$select=${USER_FIELDS.join(",")}`, {
      method: "GET",
    });
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new GraphRequestError(response.status, await errorCode(response));
    }
    return (await response.json()) as GraphUser;
  }

  async updateUser(id: string, update: UserUpdate): Promise<void> {
    const response = await this.request(this.url(id), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(update),
    });
    if (!response.ok) {
      throw new GraphRequestError(response.status, await errorCode(response));
    }
  }

  async listSubscriptions(): Promise<GraphSubscription[]> {
    const all: GraphSubscription[] = [];
    let url: string | undefined = `${GRAPH_BASE_URL}/subscriptions`;
    while (url) {
      // Only ever follow links back to Graph itself.
      if (!url.startsWith(`${GRAPH_BASE_URL}/`)) {
        throw new GraphRequestError(0, "unexpected-next-link");
      }
      const response = await this.request(url, { method: "GET" });
      if (!response.ok) {
        throw new GraphRequestError(response.status, await errorCode(response));
      }
      const page = (await response.json()) as { value?: GraphSubscription[]; "@odata.nextLink"?: string };
      all.push(...(page.value ?? []));
      url = page["@odata.nextLink"];
    }
    return all;
  }

  // The request carries clientState, so the body is never part of an error.
  async createSubscription(subscription: NewSubscription): Promise<GraphSubscription> {
    const response = await this.request(`${GRAPH_BASE_URL}/subscriptions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(subscription),
    });
    if (!response.ok) {
      throw new GraphRequestError(response.status, await errorCode(response));
    }
    return (await response.json()) as GraphSubscription;
  }

  async renewSubscription(id: string, expirationDateTime: string): Promise<GraphSubscription | null> {
    if (!OBJECT_ID_PATTERN.test(id)) {
      throw new RangeError("not a subscription ID");
    }
    const response = await this.request(`${GRAPH_BASE_URL}/subscriptions/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expirationDateTime }),
    });
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new GraphRequestError(response.status, await errorCode(response));
    }
    return (await response.json()) as GraphSubscription;
  }

  async deleteSubscription(id: string): Promise<void> {
    if (!OBJECT_ID_PATTERN.test(id)) {
      throw new RangeError("not a subscription ID");
    }
    const response = await this.request(`${GRAPH_BASE_URL}/subscriptions/${id}`, { method: "DELETE" });
    if (!response.ok && response.status !== 404) {
      throw new GraphRequestError(response.status, await errorCode(response));
    }
  }
}
