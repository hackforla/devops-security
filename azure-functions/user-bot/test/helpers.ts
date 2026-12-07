import type { GraphClient, GraphUser, UserUpdate } from "../src/graph";
import type { LogFields, Logger } from "../src/shared";

export interface CapturedLog {
  level: "info" | "warn" | "error";
  message: string;
  fields?: LogFields;
}

// A logger that records every call, so tests can assert on what was logged and,
// more importantly, on what was not.
export function captureLogger(): Logger & { lines: CapturedLog[]; text(): string } {
  const lines: CapturedLog[] = [];
  return {
    lines,
    info: (message, fields) => void lines.push({ level: "info", message, fields }),
    warn: (message, fields) => void lines.push({ level: "warn", message, fields }),
    error: (message, fields) => void lines.push({ level: "error", message, fields }),
    text: () => JSON.stringify(lines),
  };
}

export const TEST_PASSWORD = "Pw7!Pw7!Pw7!Pw7!Pw7!";
export const TEST_SLACK_ID = "U0123456789";
export const TEST_USER_ID = "0b6b2f3c-1d2e-4f50-8a9b-0c1d2e3f4a5b";
export const TEST_UPN = "new-member@civictechstructure.onmicrosoft.com";
export const TEST_CLIENT_STATE = "c".repeat(64);
export const CREATED = "2026-12-07T10:00:00Z";

// A user exactly as #242's Terraform creates one, never handled by the bot.
export function newUser(overrides: Partial<GraphUser> = {}): GraphUser {
  return {
    id: TEST_USER_ID,
    userPrincipalName: TEST_UPN,
    employeeType: "hfla-terraform",
    employeeId: TEST_SLACK_ID,
    createdDateTime: CREATED,
    lastPasswordChangeDateTime: CREATED,
    onPremisesExtensionAttributes: { extensionAttribute1: null },
    ...overrides,
  };
}

// An in-memory Graph that applies updates to the user, so a second notification sees
// what the first one wrote.
export function fakeGraph(initial: GraphUser | null) {
  let user = initial;
  const updates: UserUpdate[] = [];
  const graph: GraphClient & { updates: UserUpdate[]; user(): GraphUser | null; failUpdates: number } = {
    updates,
    failUpdates: 0,
    user: () => user,
    async getUser() {
      return user === null ? null : structuredClone(user);
    },
    async updateUser(_id, update) {
      if (graph.failUpdates > 0) {
        graph.failUpdates--;
        throw new Error("update failed");
      }
      updates.push(structuredClone(update));
      if (user !== null) {
        if (update.passwordProfile) {
          user = { ...user, lastPasswordChangeDateTime: "2026-12-07T10:00:30Z" };
        }
        if (update.onPremisesExtensionAttributes) {
          user = { ...user, onPremisesExtensionAttributes: { ...update.onPremisesExtensionAttributes } };
        }
      }
    },
  };
  return graph;
}
