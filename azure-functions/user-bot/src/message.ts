// The tenant's own sign-in, via its default domain, so the person lands in Hack for
// LA's directory rather than a personal Microsoft account.
export const SIGN_IN_URL = "https://portal.azure.com/civictechstructure.onmicrosoft.com";

// Microsoft's short link to the signed-in user's own security info page, where MFA
// methods are added. It works for any Entra account, but only once signed in; hence the
// "once signed in" in the message.
export const MFA_SETUP_URL = "https://aka.ms/mfasetup";

// Slack mrkdwn. The user principal name and password are in inline code so that
// characters such as * and _ are shown literally rather than read as formatting.
export function buildWelcomeMessage(userPrincipalName: string, password: string): string {
  return [
    "Your Hack for LA Azure account is ready.",
    "",
    `*Sign-in page:* ${SIGN_IN_URL}`,
    `*User name:* \`${userPrincipalName}\``,
    `*Temporary password:* \`${password}\``,
    "",
    "The first time you sign in you will be asked to replace this password with one of your own, " +
      "and then to set up multi-factor authentication (MFA). Do both straight away.",
    "",
    `*Set up MFA (once signed in):* ${MFA_SETUP_URL}`,
    "",
    "If the password does not work, ask the DevOps team on Slack for a new one.",
  ].join("\n");
}
