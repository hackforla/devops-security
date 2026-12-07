import { timingSafeEqual } from "node:crypto";

// What both of Microsoft Graph's webhook routes need: /api/notifications (changes to
// users) and /api/lifecycle (events about the subscription itself).

export interface WebhookRequest {
  // From the query string. Present only on the validation request.
  validationToken: string | null;
  body: string;
}

export interface WebhookResponse {
  status: number;
  body?: string;
  contentType?: string;
}

// Graph posts this when a subscription is created or renewed, to each URL the
// subscription names, and expects the token back as plain text within 10 seconds. It
// carries no clientState.
export function validationResponse(request: WebhookRequest): WebhookResponse | null {
  if (request.validationToken === null) {
    return null;
  }
  return { status: 200, body: request.validationToken, contentType: "text/plain" };
}

// The `value` array of a notification body, or null if the body isn't one.
export function parseNotifications<T>(body: string): T[] | null {
  try {
    const parsed = JSON.parse(body) as { value?: unknown };
    return Array.isArray(parsed.value) ? (parsed.value as T[]) : null;
  } catch {
    return null;
  }
}

// Constant time, so the response time does not reveal how much of a guess was right.
export function sameSecret(received: unknown, expected: string): boolean {
  if (typeof received !== "string") {
    return false;
  }
  const a = Buffer.from(received, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}
