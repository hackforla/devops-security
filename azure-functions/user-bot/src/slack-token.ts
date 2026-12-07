// The Slack bot token the bot sends DMs with. It is the AWS user-bot's token: both bots
// post as the same Slack app (see README.md, "The Slack token"). It lives in the
// Function's Key Vault as slack-bot-token, set by hand so it never reaches Terraform
// state or git.
//
// The Lambda's slack-token.ts does the same job for SSM. It isn't imported here because it
// pulls in the AWS SDK.

export const SLACK_TOKEN_SECRET_NAME = "slack-bot-token";

// Slack bot tokens start with this. Anything else is a placeholder, a user token, or a
// mistake, and the bot refuses to act rather than reset a password it can't deliver.
export const SLACK_BOT_TOKEN_PREFIX = "xoxb-";

// Messages name the secret and the failure, never the value.
export class SlackTokenError extends Error {
  override name = "SlackTokenError";
}

// Reads the token once per instance and reuses it. A failed read is not cached, so the
// next new user tries again rather than failing until a restart. That matters right
// after the token is first set or rotated.
export function createSlackTokenLoader(readSecret: () => Promise<string | undefined>): () => Promise<string> {
  let cached: Promise<string> | undefined;

  async function load(): Promise<string> {
    let value: string | undefined;
    try {
      value = await readSecret();
    } catch (error) {
      const name = error instanceof Error ? error.name : "UnknownError";
      throw new SlackTokenError(`could not read the ${SLACK_TOKEN_SECRET_NAME} secret: ${name}`);
    }
    if (!value?.startsWith(SLACK_BOT_TOKEN_PREFIX)) {
      throw new SlackTokenError(`the ${SLACK_TOKEN_SECRET_NAME} secret is missing or does not hold a Slack bot token`);
    }
    return value;
  }

  return () => {
    cached ??= load().catch((error: unknown) => {
      cached = undefined;
      throw error;
    });
    return cached;
  };
}
