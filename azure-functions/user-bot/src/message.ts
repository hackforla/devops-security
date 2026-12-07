// The tenant's own sign-in, via its default domain, so the person lands in Hack for
// LA's directory rather than a personal Microsoft account.
export const SIGN_IN_URL = "https://portal.azure.com/civictechstructure.onmicrosoft.com";

// Slack mrkdwn. The user principal name and password are in inline code so that
// characters such as * and _ are shown literally rather than read as formatting.
//
// No MFA link, unlike the AWS bot's message: Entra walks the person through setting up
// MFA as part of their first sign-in (checked 2026-12-07 on #245's end-to-end test).
export function buildWelcomeMessage(userPrincipalName: string, password: string): string {
  return [
    "Your Hack for LA Azure account is ready.",
    "",
    `*Sign-in page:* ${SIGN_IN_URL}`,
    `*User name:* \`${userPrincipalName}\``,
    `*Temporary password:* \`${password}\``,
    "",
    "The first time you sign in you will be asked to replace this password with one of your own. " +
      "Azure will then take you straight through setting up multi-factor authentication (MFA).",
    "",
    "If the password does not work, ask the DevOps team on Slack for a new one.",
  ].join("\n");
}
