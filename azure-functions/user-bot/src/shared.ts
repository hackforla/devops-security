// The parts of the AWS user-bot Lambda this Function reuses as they are. esbuild
// bundles them from lambda/user-bot, so there is one password generator and one sender
// interface for both bots. Both workflows under .github/workflows/azure-user-bot-*.yml
// watch these files, so a change to one of them is tested and deployed here too.
//
// Only modules with no npm dependencies are imported, so neither package has to carry
// the other's dependencies.

export { generatePassword } from "../../../lambda/user-bot/src/password";
export type { LogFields, Logger } from "../../../lambda/user-bot/src/logger";
export type { DirectMessage, MessageSender } from "../../../lambda/user-bot/src/senders/types";
export { StubMessageSender } from "../../../lambda/user-bot/src/senders/stub";
export { SlackMessageSender, SlackSendError } from "../../../lambda/user-bot/src/senders/slack";
