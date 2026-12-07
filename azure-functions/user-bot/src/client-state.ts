// clientState is a secret Microsoft Graph echoes in every change notification. It is
// set when the subscription is created (subscription.ts), and a notification that does
// not carry it did not come from that subscription.
//
// It lives in the Function's Key Vault as graph-client-state, set by hand so its value
// never reaches Terraform state (see README.md, "Hand steps"). Its Key Vault version is
// carried in the subscription's URLs, so that after the secret is changed the next
// renew-subscription run notices and recreates the subscription with the new value.

export const CLIENT_STATE_SECRET_NAME = "graph-client-state";

// Graph allows up to 128 characters. Anything shorter than this is a placeholder or a
// mistake, not a secret, and accepting it would let notifications be forged.
export const MIN_CLIENT_STATE_LENGTH = 32;

export interface ClientState {
  value: string;
  version: string;
}

// Names the problem, never the value.
export class ClientStateError extends Error {
  override name = "ClientStateError";
}

export interface ClientStateLoader {
  // The value, cached for the life of the instance: used to check notifications.
  load(): Promise<string>;
  // Read from Key Vault every time, and replaces the cache: used by renew-subscription.
  // Until it runs after a change, the cache keeps matching the subscription that still
  // carries the old value.
  loadFresh(): Promise<ClientState>;
}

export function createClientStateLoader(
  readSecret: () => Promise<{ value?: string; version?: string }>,
): ClientStateLoader {
  let cached: string | undefined;

  async function loadFresh(): Promise<ClientState> {
    let secret: { value?: string; version?: string };
    try {
      secret = await readSecret();
    } catch (error) {
      const name = error instanceof Error ? error.name : "UnknownError";
      throw new ClientStateError(`could not read the ${CLIENT_STATE_SECRET_NAME} secret: ${name}`);
    }

    const { value, version } = secret;
    if (!value || value.length < MIN_CLIENT_STATE_LENGTH) {
      throw new ClientStateError(
        `the ${CLIENT_STATE_SECRET_NAME} secret is missing or shorter than ${MIN_CLIENT_STATE_LENGTH} characters`,
      );
    }
    if (!version) {
      throw new ClientStateError(`the ${CLIENT_STATE_SECRET_NAME} secret has no version`);
    }

    cached = value;
    return { value, version };
  }

  // A failed or invalid read is not cached, so setting the secret takes effect without a
  // restart.
  async function load(): Promise<string> {
    return cached ?? (await loadFresh()).value;
  }

  return { load, loadFresh };
}
