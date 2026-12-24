import type { ToolFeature } from './tool-policy';

/**
 * The plan / launch gates each existing Maestro tool needs, matching the REST
 * routes that do the same thing. Merged into the tool policies by the gate;
 * checked at run time by `MaestroToolFeatures`.
 *
 *  - Inbox reads and every channel message tool (read or send) sit behind
 *    `inbox:use`, like the Inbox routes (`@RequiresFeature('inbox:use')` on
 *    InboxController, ConversationsController, the WhatsApp controllers…).
 *  - WhatsApp, Discord and Slack tools also need their launch switch.
 *    Creating a Discord / Slack channel is a channels route (no plan gate),
 *    so those two carry the launch switch only.
 *  - Campaign tools need the Campaigns launch switch, like every campaigns
 *    controller (`CampaignsLaunchGuard`).
 *
 * A tool not listed has no plan or launch gate. tool-features.map.spec fails
 * on a key that is not a real tool.
 */
const INBOX: ToolFeature = { plan: 'inbox:use' };
const WHATSAPP: ToolFeature = { launch: 'whatsapp' };
const DISCORD: ToolFeature = { launch: 'discord' };
const SLACK: ToolFeature = { launch: 'slack' };
const CAMPAIGNS: ToolFeature = { launch: 'campaigns' };

export const TOOL_FEATURES: Record<string, ToolFeature[]> = {
  // inbox (conversation model)
  get_inbox_summary: [INBOX],
  list_conversations: [INBOX],
  get_conversation: [INBOX],
  // discord
  list_discord_channels: [INBOX, DISCORD],
  read_discord_messages: [INBOX, DISCORD],
  list_discord_dm_contacts: [INBOX, DISCORD],
  send_discord_message: [INBOX, DISCORD],
  send_discord_dm: [INBOX, DISCORD],
  delete_discord_message: [INBOX, DISCORD],
  create_discord_channel: [DISCORD],
  // slack
  list_slack_channels: [INBOX, SLACK],
  read_slack_messages: [INBOX, SLACK],
  list_slack_members: [INBOX, SLACK],
  send_slack_message: [INBOX, SLACK],
  send_slack_dm: [INBOX, SLACK],
  delete_slack_message: [INBOX, SLACK],
  create_slack_channel: [SLACK],
  // telegram (live for everyone: plan gate only)
  list_telegram_chats: [INBOX],
  read_telegram_messages: [INBOX],
  send_telegram_message: [INBOX],
  // whatsapp
  list_whatsapp_chats: [INBOX, WHATSAPP],
  read_whatsapp_messages: [INBOX, WHATSAPP],
  send_whatsapp_message: [INBOX, WHATSAPP],
  // campaigns
  list_campaigns: [CAMPAIGNS],
  get_campaign: [CAMPAIGNS],
};
