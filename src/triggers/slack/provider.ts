import type { ProjectConfigurationStore } from "../../configuration/store.js";
import type { CompiledTriggerConfig } from "../../config/index.js";
import type {
  AttachmentCapabilityRegistry,
  AttachmentDescriptor,
} from "../../attachments/capabilities.js";
import { reportFailure } from "../../failures/index.js";
import { agentFailureNotice, missingBillingUrl } from "../failure-notice.js";
import {
  type TriggerProvider,
  type TriggerProviderMatch,
  type TriggerProviderReactionState,
} from "../index.js";
import type { SlackBotClient, SlackThreadMessage, SlackUserProfile } from "./client.js";
import {
  isIgnoredSlackMessage,
  NormalizedSlackMentionEventSchema,
  type NormalizedSlackMentionEvent,
} from "./events.js";
import {
  matchSlackTriggers,
  readSlackInvocationParserMessage,
  readSlackPromptBody,
} from "./match.js";
import { matchesInputFilters, parseInvocation } from "../invocation.js";

export interface SlackAttachmentLocator {
  id: string;
  filename: string;
  content_type: string | null;
  size: number | null;
}

interface SlackThreadContextLocator {
  status: "deferred";
  channel: { id: string };
  thread: { ts: string };
  before: { ts: string };
}

export interface SlackMergeData {
  slack: {
    event_type: "app_mention" | "message";
    event_id: string;
    event_ts: string;
    event_time: number;
    connection_id: string | null;
    team: { id: string };
    app: { id: string };
    trigger_message: {
      ts: string;
      content: string;
      body: string;
      author: { id: string };
      channel: { id: string };
      thread: { ts: string } | null;
      created_at: string;
      attachments: SlackAttachmentLocator[];
    };
    trigger_thread_context:
      | SlackThreadContextLocator
      | {
          status: "not_applicable";
        };
  };
}

interface SlackMergeMessage {
  ts: string;
  content: string;
  author: { id: string };
  channel: { id: string };
  created_at: string;
  attachments: AttachmentDescriptor[];
}

interface SlackContextPayload {
  status: "available" | "incomplete" | "unavailable" | "not_applicable";
  messages: SlackMergeMessage[];
}

/**
 * Where the mention was posted, so an agent can address that message or its thread, and the
 * files posted with it, which the thread's earlier messages never include.
 */
interface SlackMaterializedTriggerMessage {
  ts: string;
  author: { id: string } & SlackUserProfile;
  channel: { id: string };
  thread: { ts: string } | null;
  attachments: AttachmentDescriptor[];
}

export interface SlackMaterializedContext {
  slack: {
    team: { id: string };
    trigger_message: SlackMaterializedTriggerMessage;
    thread: SlackContextPayload;
  };
}

export interface SlackTriggerContext {
  provider: "slack";
  target: SlackOutputContext;
  event: SlackMergeData;
}

export interface SlackOutputContext {
  provider: "slack";
  organizationId: string;
  teamId: string;
  connectionId?: string;
  channelId: string;
  threadTs: string;
  messageTs: string;
}

type SlackReactionPhase = "accepted" | "started";

const FOLLOW_THREAD_WINDOW_MS = 24 * 60 * 60 * 1_000;

function slackConversationKey(event: NormalizedSlackMentionEvent, connectionId?: string): string {
  return JSON.stringify([
    "slack",
    event.teamId,
    ...(connectionId === undefined ? [] : [connectionId]),
    event.channelId,
    event.threadTs ?? event.messageTs,
  ]);
}

export function createSlackTriggerProvider(options: {
  configurationStoreForProject: (projectId: string) => ProjectConfigurationStore;
  botUserIdForWorkspace(
    organizationId: string,
    teamId: string,
    connectionId?: string,
  ): Promise<string | undefined>;
  useLegacyConversationKey?(organizationId: string, connectionId: string): Promise<boolean>;
  client: SlackBotClient;
  attachments?: AttachmentCapabilityRegistry;
  billingUrlForOrganization?: (organizationId: string) => Promise<string>;
  findPostedThread?: import("../../db/types.js").Database["findSlackPostedThread"];
  /** When an agent last started in this conversation, for `follow_threads`. */
  lastAgentStartInConversation?(projectId: string, key: string): Promise<Date | undefined>;
}): TriggerProvider<"slack", SlackTriggerContext, SlackOutputContext, SlackMaterializedContext> {
  // An un-mentioned thread reply is followed only while the bot is active in that thread.
  async function followsThread(
    triggers: readonly Pick<CompiledTriggerConfig, "on" | "filters">[],
    event: NormalizedSlackMentionEvent,
    projectId: string,
    conversationKey: string,
  ): Promise<boolean> {
    if (event.mentioned || event.channelType === "im" || event.threadTs === null) return false;
    if (!triggers.some((candidate) => candidate.filters?.follow_threads === true)) return false;
    const started = await options.lastAgentStartInConversation?.(projectId, conversationKey);
    return started !== undefined && Date.now() - started.getTime() < FOLLOW_THREAD_WINDOW_MS;
  }

  async function findActivePostedThread(
    trigger: { organizationId: string; connectionId?: string | null | undefined },
    event: NormalizedSlackMentionEvent,
  ) {
    if (!trigger.connectionId || event.threadTs === null) return undefined;
    const thread = await options.findPostedThread?.(
      trigger.organizationId,
      trigger.connectionId,
      event.channelId,
      event.threadTs,
    );
    return thread && thread.expiresAt.getTime() > Date.now() ? thread : undefined;
  }

  async function conversationScope(
    event: NormalizedSlackMentionEvent,
    organizationId: string,
    connectionId: string | undefined,
  ) {
    const legacy =
      connectionId === undefined
        ? undefined
        : await options.useLegacyConversationKey?.(organizationId, connectionId);
    return {
      legacy,
      conversationKey: slackConversationKey(event, legacy ? undefined : connectionId),
    };
  }

  return {
    name: "slack",
    eventNames: ["slack.mention"],
    async match(trigger) {
      const rawEvent = NormalizedSlackMentionEventSchema.parse(trigger.payload);
      if (isIgnoredSlackMessage(rawEvent.content)) return "trigger_filters_rejected";
      const connectionId = trigger.connectionId ?? undefined;
      const botUserId = await options.botUserIdForWorkspace(
        trigger.organizationId,
        rawEvent.teamId,
        connectionId,
      );
      if (botUserId === undefined) return "configuration_unavailable";
      const stored = await options
        .configurationStoreForProject(trigger.projectId)
        .getRevision(trigger.configurationRevisionId);
      if (stored === undefined) return "configuration_unavailable";
      if (!stored.configuration.triggers.some((candidate) => candidate.on === trigger.source))
        return "no_trigger_for_source";
      const event = needsSlackUsername(stored.configuration.triggers, rawEvent.author.id)
        ? await enrichSlackAuthor(rawEvent, trigger.organizationId, connectionId, options.client)
        : rawEvent;
      const postedThread = await findActivePostedThread(trigger, rawEvent);
      if (postedThread && postedThread.projectId !== trigger.projectId)
        return "trigger_filters_rejected";
      const { legacy, conversationKey } = await conversationScope(
        rawEvent,
        trigger.organizationId,
        connectionId,
      );
      const candidates = stored.configuration.triggers.filter(({ filters }) => {
        if (filters?.postedThreadOrigin !== postedThread?.triggerName) return false;
        if (filters?.slackAppId !== undefined) return filters.slackAppId === rawEvent.appId;
        // A pre-upgrade workspace-wide trigger belongs to the original Slack app, even when
        // another trigger in its revision causes an event for a newer app to reach this matcher.
        return filters?.connectionId !== undefined || legacy !== false;
      });
      const matchedTriggers = matchSlackTriggers(
        { triggers: candidates },
        event,
        botUserId,
        trigger.connectionId,
        postedThread !== undefined ||
          (await followsThread(candidates, event, trigger.projectId, conversationKey)),
      );
      if (matchedTriggers.length === 0) return "trigger_filters_rejected";
      const matches: TriggerProviderMatch<SlackTriggerContext, SlackOutputContext>[] = [];

      const triggerContext = slackMatchContext(
        rawEvent,
        botUserId,
        trigger.organizationId,
        connectionId,
      );
      const outputContext = triggerContext.target;
      const conversation = {
        key: postedThread?.continuationKey ?? conversationKey,
        label: "Slack thread",
      };
      for (const match of matchedTriggers) {
        const compiledTrigger = stored.configuration.triggers.find(
          (candidate) => candidate.name === match.trigger.name,
        );
        if (compiledTrigger === undefined)
          throw new Error(`compiled trigger not found: ${match.trigger.name}`);
        const invocation = parseInvocation(
          rawEvent.content,
          compiledTrigger.inputs,
          undefined,
          readSlackInvocationParserMessage(rawEvent, botUserId, compiledTrigger.filters),
        );
        const matched = {
          conversation,
          triggerName: match.trigger.name,
          triggerContext,
          outputContext,
          configurationRevisionId: stored.revision.id,
          hubConfig: stored.configuration,
        };
        if (invocation.status === "rejected") {
          matches.push({ ...matched, invocation });
          continue;
        }
        if (matchesInputFilters(invocation.inputs, compiledTrigger.filters?.inputs)) {
          matches.push({ ...matched, invocation });
        }
      }
      return matches.length === 0 ? "trigger_filters_rejected" : matches;
    },
    async materializeContext(launch): Promise<SlackMaterializedContext> {
      const {
        team,
        connection_id: connectionId,
        trigger_thread_context: locator,
      } = launch.triggerContext.event.slack;
      const { ts, channel, thread, attachments, author } =
        launch.triggerContext.event.slack.trigger_message;
      const profile = await readSlackUserProfile(options.client, {
        organizationId: launch.organizationId,
        teamId: team.id,
        ...(connectionId == null ? {} : { connectionId }),
        userId: author.id,
      });
      const triggerMessage: SlackMaterializedTriggerMessage = {
        ts,
        author: { id: author.id, ...profile },
        channel: { id: channel.id },
        thread: thread === null ? null : { ts: thread.ts },
        attachments: await registerAttachments(
          attachments.map((attachment) => ({
            id: attachment.id,
            filename: attachment.filename,
            contentType: attachment.content_type,
            size: attachment.size,
          })),
          launch.providerEventReceiptId,
          launch.organizationId,
          launch.triggerContext.event.slack.team.id,
          launch.triggerContext.event.slack.connection_id,
          launch.executionId,
          options.attachments,
        ),
      };
      if (locator.status === "not_applicable") {
        return {
          slack: {
            team,
            trigger_message: triggerMessage,
            thread: { status: "not_applicable", messages: [] },
          },
        };
      }
      if (options.client.readThreadMessages === undefined) {
        return {
          slack: {
            team,
            trigger_message: triggerMessage,
            thread: { status: "unavailable", messages: [] },
          },
        };
      }
      let history;
      try {
        history = await options.client.readThreadMessages({
          organizationId: launch.organizationId,
          teamId: team.id,
          ...(connectionId == null ? {} : { connectionId }),
          channelId: locator.channel.id,
          threadTs: locator.thread.ts,
          beforeTs: locator.before.ts,
        });
      } catch (error) {
        reportFailure(
          error,
          { operation: "slack.thread.hydrate", component: "triggers", provider: "slack" },
          {
            diagnostic: {
              teamId: launch.triggerContext.event.slack.team.id,
              channelId: locator.channel.id,
            },
          },
        );
        return {
          slack: {
            team,
            trigger_message: triggerMessage,
            thread: { status: "unavailable", messages: [] },
          },
        };
      }
      const messages = await Promise.all(
        history.messages.map(async (message) => ({
          ts: message.ts,
          content: message.content,
          author: message.author,
          channel: { id: locator.channel.id },
          created_at: message.createdAt,
          attachments: await registerAttachments(
            message.attachments,
            launch.providerEventReceiptId,
            launch.organizationId,
            launch.triggerContext.event.slack.team.id,
            launch.triggerContext.event.slack.connection_id,
            launch.executionId,
            options.attachments,
          ),
        })),
      );
      return {
        slack: {
          team,
          trigger_message: triggerMessage,
          thread: {
            status: history.complete ? "available" : "incomplete",
            messages,
          },
        },
      };
    },
    async onDispatchAccepted(context, _outputContext, reactionState) {
      if (slackReactionPhase(reactionState) !== undefined) return reactionState;
      await addReactionSafely(options.client, reactionTarget(context), "eyes");
      return { phase: "accepted" };
    },
    async onAgentExecutionStarted(context, _outputContext, reactionState) {
      if (slackReactionPhase(reactionState) === "started") return reactionState;
      await replaceReaction(
        options.client,
        reactionTarget(context),
        "eyes",
        "hourglass_flowing_sand",
      );
      return { phase: "started" };
    },
    async onAgentExecutionCompleted(context, _outputContext, _result, reactionState) {
      const target = reactionTarget(context);
      await removeReactionForPhase(options.client, target, reactionState, "started");
      await addReaction(options.client, target, "white_check_mark");
      return null;
    },
    async onAgentExecutionFailed(context, _output, reason, reactionState) {
      await failWithNotice(
        options.client,
        reactionTarget(context),
        await agentFailureNotice(
          reason,
          context.target.organizationId,
          options.billingUrlForOrganization ?? missingBillingUrl,
        ),
        reactionState,
      );
      return null;
    },
    async onMachineTerminated(context, reason, reactionState) {
      if (reason === "launch_failed" || reason === "daemon_disconnected") {
        await failWithNotice(
          options.client,
          reactionTarget(context),
          `Paseo agent failed: ${reason}`,
          reactionState,
        );
        return null;
      }
      return reactionState;
    },
  };
}

function slackMatchContext(
  event: NormalizedSlackMentionEvent,
  botUserId: string,
  organizationId: string,
  connectionId: string | undefined,
): SlackTriggerContext {
  return {
    provider: "slack",
    target: {
      provider: "slack",
      organizationId,
      teamId: event.teamId,
      ...(connectionId === undefined ? {} : { connectionId }),
      channelId: event.channelId,
      threadTs: event.threadTs ?? event.messageTs,
      messageTs: event.messageTs,
    },
    event: buildSlackMergeData(event, botUserId, connectionId),
  };
}

function reactionTarget(context: SlackTriggerContext): SlackOutputContext {
  const connectionId = context.target.connectionId ?? context.event?.slack?.connection_id;
  return connectionId == null ? context.target : { ...context.target, connectionId };
}

async function enrichSlackAuthor(
  event: NormalizedSlackMentionEvent,
  organizationId: string,
  connectionId: string | undefined,
  client: SlackBotClient,
): Promise<NormalizedSlackMentionEvent> {
  const profile = await readSlackUserProfile(client, {
    organizationId,
    teamId: event.teamId,
    ...(connectionId === undefined ? {} : { connectionId }),
    userId: event.author.id,
  });
  return profile?.username
    ? { ...event, author: { ...event.author, username: profile.username } }
    : event;
}

async function readSlackUserProfile(
  client: SlackBotClient,
  input: { organizationId: string; teamId: string; connectionId?: string; userId: string },
): Promise<SlackUserProfile | undefined> {
  try {
    return await client.lookupUserProfile?.(input);
  } catch (error) {
    reportFailure(
      error,
      { operation: "slack.user.lookup", component: "triggers", provider: "slack" },
      { diagnostic: { teamId: input.teamId, userId: input.userId } },
    );
    return undefined;
  }
}

function needsSlackUsername(
  triggers: readonly Pick<CompiledTriggerConfig, "on" | "filters">[],
  authorId: string,
): boolean {
  return triggers.some(
    (candidate) =>
      candidate.on === "slack.mention" &&
      candidate.filters?.from_users !== undefined &&
      !candidate.filters.from_users.includes("*") &&
      !candidate.filters.from_users.includes(authorId),
  );
}

async function removeReactionForPhase(
  client: SlackBotClient,
  target: SlackOutputContext,
  reactionState: TriggerProviderReactionState | undefined,
  fallbackPhase?: SlackReactionPhase,
): Promise<void> {
  const phase = slackReactionPhase(reactionState) ?? fallbackPhase;
  if (phase === "accepted") {
    await removeReactionSafely(client, target, "eyes");
    return;
  }
  if (phase === "started") {
    await removeReactionSafely(client, target, "hourglass_flowing_sand");
    return;
  }
  await removeReactionSafely(client, target, "eyes");
  await removeReactionSafely(client, target, "hourglass_flowing_sand");
}

function slackReactionPhase(
  reactionState: TriggerProviderReactionState | undefined,
): SlackReactionPhase | undefined {
  if (typeof reactionState !== "object" || reactionState === null || Array.isArray(reactionState)) {
    return undefined;
  }
  const phase = reactionState["phase"];
  return phase === "accepted" || phase === "started" ? phase : undefined;
}

function buildSlackMergeData(
  event: NormalizedSlackMentionEvent,
  botUserId: string,
  connectionId: string | null | undefined,
): SlackMergeData {
  return {
    slack: {
      event_type: event.mentioned ? "app_mention" : "message",
      event_id: event.id,
      event_ts: event.eventTs,
      event_time: event.eventTime,
      connection_id: connectionId ?? null,
      team: { id: event.teamId },
      app: { id: event.appId },
      trigger_message: {
        ts: event.messageTs,
        content: event.content,
        body: readSlackPromptBody(event, botUserId),
        author: event.author,
        channel: { id: event.channelId },
        thread: event.threadTs === null ? null : { ts: event.threadTs },
        created_at: event.createdAt,
        attachments: event.attachments.map((attachment) => ({
          id: attachment.id,
          filename: attachment.filename,
          content_type: attachment.contentType,
          size: attachment.size,
        })),
      },
      trigger_thread_context:
        event.threadTs === null
          ? { status: "not_applicable" }
          : {
              status: "deferred",
              channel: { id: event.channelId },
              thread: { ts: event.threadTs },
              before: { ts: event.messageTs },
            },
    },
  };
}

async function registerAttachments(
  source: SlackThreadMessage["attachments"],
  providerEventReceiptId: string,
  organizationId: string,
  teamId: string,
  connectionId: string | null,
  executionId: string,
  attachments: AttachmentCapabilityRegistry | undefined,
): Promise<AttachmentDescriptor[]> {
  if (source.length === 0) return [];
  if (attachments === undefined) throw new Error("attachment capability unavailable");
  if (connectionId === null) {
    throw new Error("attachment ownership unavailable");
  }
  const references = await Promise.all(
    source.map((file) =>
      attachments.register({
        providerEventReceiptId,
        organizationId,
        connectionId,
        provider: "slack",
        sourceId: file.id,
        locator: { teamId, fileId: file.id },
        filename: file.filename,
        contentType: file.contentType,
        byteSize: file.size,
      }),
    ),
  );
  return references.map((reference) => attachments.materialize(reference, executionId));
}

async function replaceReaction(
  client: SlackBotClient,
  event: SlackOutputContext,
  from: string,
  to: string,
): Promise<void> {
  await removeReactionSafely(client, event, from);
  await addReactionSafely(client, event, to);
}

async function failWithNotice(
  client: SlackBotClient,
  event: SlackOutputContext,
  reason: string,
  reactionState?: TriggerProviderReactionState,
): Promise<void> {
  await removeReactionForPhase(client, event, reactionState);
  await addReaction(client, event, "x");
  await client.sendMessage({
    organizationId: event.organizationId,
    teamId: event.teamId,
    ...(event.connectionId === undefined ? {} : { connectionId: event.connectionId }),
    channelId: event.channelId,
    threadTs: event.threadTs,
    content: reason,
  });
}

async function addReaction(
  client: SlackBotClient,
  event: SlackOutputContext,
  name: string,
): Promise<void> {
  await client.addReaction({
    organizationId: event.organizationId,
    teamId: event.teamId,
    ...(event.connectionId === undefined ? {} : { connectionId: event.connectionId }),
    channelId: event.channelId,
    messageTs: event.messageTs,
    name,
  });
}

async function addReactionSafely(
  client: SlackBotClient,
  event: SlackOutputContext,
  name: string,
): Promise<void> {
  try {
    await client.addReaction({
      organizationId: event.organizationId,
      teamId: event.teamId,
      ...(event.connectionId === undefined ? {} : { connectionId: event.connectionId }),
      channelId: event.channelId,
      messageTs: event.messageTs,
      name,
    });
  } catch (error) {
    reportFailure(
      error,
      { operation: "slack.reaction.add", component: "triggers", provider: "slack" },
      { diagnostic: { teamId: event.teamId, reaction: name } },
    );
  }
}

async function removeReactionSafely(
  client: SlackBotClient,
  event: SlackOutputContext,
  name: string,
): Promise<void> {
  try {
    await client.removeReaction({
      organizationId: event.organizationId,
      teamId: event.teamId,
      ...(event.connectionId === undefined ? {} : { connectionId: event.connectionId }),
      channelId: event.channelId,
      messageTs: event.messageTs,
      name,
    });
  } catch (error) {
    reportFailure(
      error,
      { operation: "slack.reaction.cleanup", component: "triggers", provider: "slack" },
      { diagnostic: { teamId: event.teamId, reaction: name } },
    );
  }
}
