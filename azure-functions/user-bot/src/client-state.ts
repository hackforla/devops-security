// clientState is a secret Microsoft Graph echoes in every change notification. It is
// set when the subscription is created (hackforla/devops-security#244), and a
// notification that does not carry it did not come from that subscription.
//
// It lives in the Function's Key Vault as graph-client-state, set by hand so its value
// never reaches Terraform state (see README.md, "Hand steps").

export const CLIENT_STATE_SECRET_NAME = "graph-client-state";

// Graph allows up to 128 characters. Anything shorter than this is a placeholder or a
// mistake, not a secret, and accepting it would let notifications be forged.
export const MIN_CLIENT_STATE_LENGTH = 32;

// Names the problem, never the value.
export class ClientStateError extends Error {
  override name = "ClientStateError";
}

// Reads the secret once and caches it for the life of the instance. A failed or
// invalid read is not cached, so setting the secret takes effect without a restart.
export function createClientStateLoader(readSecret: () => Promise<string | undefined>) {
  let cached: string | undefined;

  return async function loadClientState(): Promise<string> {
    if (cached !== undefined) {
      return cached;
    }

    let value: string | undefined;
    try {
      value = await readSecret();
    } catch (error) {
      const name = error instanceof Error ? error.name : "UnknownError";
      throw new ClientStateError(`could not read the ${CLIENT_STATE_SECRET_NAME} secret: ${name}`);
    }

    if (!value || value.length < MIN_CLIENT_STATE_LENGTH) {
      throw new ClientStateError(
        `the ${CLIENT_STATE_SECRET_NAME} secret is missing or shorter than ${MIN_CLIENT_STATE_LENGTH} characters`,
      );
    }

    cached = value;
    return value;
  };
}
