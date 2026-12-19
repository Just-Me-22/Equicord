/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isPluginEnabled } from "@api/PluginManager";
import betterActivities from "@equicordplugins/betterActivities";
import showMeYourName from "@plugins/showMeYourName";
import { classNameFactory } from "@utils/css";
import { classes } from "@utils/misc";
import { Activity, ApplicationStream, Channel, Message, OnlineStatus, ReactionEmoji, User } from "@vencord/discord-types";
import { MessageType } from "@vencord/discord-types/enums";
import { findByCodeLazy, findComponentByCodeLazy, findCssClassesLazy } from "@webpack";
import { CallStore, DraftStore, DraftType, ExperimentStore, IconUtils, NavigationRouter, Parser, ReadStateStore, ReferencedMessageStore, RelationshipStore, SelectedChannelStore, SnowflakeUtils, StreamerModeStore, Tooltip, TypingStore, useEffect, useRef, UserGuildSettingsStore, UserStore, useStateFromStores, VoiceStateStore } from "@webpack/common";

import { MUTED_BELL_ICON, muteDescription } from "./Actions";
import { attachmentSummary, displayName, formatDuration, formatExactTimestamp, formatRelativeTime, formatTimestamp, FullCardMedia, getMessageContent, getVoiceNote, Icons, isSnowflake, isStale, markKeywords, plainText } from "./content";
import { reactionOn, useLastMessage, useMinute, useTranslation, useVoiceState } from "./hooks";
import { settings } from "./settings";

const cl = classNameFactory("vc-message-peek-");

const PrivateChannelClasses = findCssClassesLazy("subtext", "channel", "interactive");
const ActivityClasses = findCssClassesLazy("textWithIconContainer", "icon", "truncated", "container", "textXs");

const hasRelevantActivity: (props: ActivityCheckProps) => boolean = findByCodeLazy(".OFFLINE||", ".INVISIBLE)return!1");
const ActivityText: React.ComponentType<ActivityTextProps> = findComponentByCodeLazy('"ActivityStatus"');

const ONE_HOUR_MS = 60 * 60 * 1000;
const CALL_ICON = "M6.62 10.79a15.05 15.05 0 0 0 6.59 6.59l2.2-2.2a1 1 0 0 1 1.01-.24c1.12.37 2.33.57 3.58.57a1 1 0 0 1 1 1V20a1 1 0 0 1-1 1C10.61 21 3 13.39 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.45.57 3.57a1 1 0 0 1-.25 1.02l-2.2 2.2Z";
const OUTBOUND_ICON = "M7 17 17 7M17 7H8M17 7v9";
const ACK_ICON = "M5 12.5 9.5 17 19 7.5";

interface ActivityCheckProps {
    activities: Activity[] | null;
    status: OnlineStatus;
    applicationStream: ApplicationStream | null;
    voiceChannel: Channel | null;
}

interface ActivityTextProps {
    user: User;
    activities: Activity[] | null;
    applicationStream: ApplicationStream | null;
    voiceChannel: Channel | null;
}

export interface PrivateChannelProps extends ActivityCheckProps {
    nameplate?: { palette?: { darkBackground?: string; lightBackground?: string; }; };
    channel: Channel;
    user: User;
}

interface CallInfo {
    active: boolean;
    startedAt: number;
    participants: number;
}

function getActivityIcons(activities: Activity[] | null, user: User): React.ReactNode {
    if (!activities?.length || !isPluginEnabled(betterActivities.name)) return null;

    return betterActivities.renderActivityList({
        activities,
        user,
        hideTooltip: false
    });
}

function typingName(userId: string) {
    const user = UserStore.getUser(userId);
    const smynName = user && isPluginEnabled(showMeYourName.name)
        ? showMeYourName.getTypingMemberListProfilesReactionsVoiceNameText({ user, type: "typingIndicator" })
        : null;
    return smynName || displayName(userId);
}

function authorNameOf(message: Message, smynName: string | null) {
    if (message.author.id === UserStore.getCurrentUser()?.id) return "You";
    return smynName || RelationshipStore.getNickname(message.author.id) || message.author.globalName || message.author.username;
}

function useTyping(channelId: string) {
    return useStateFromStores([TypingStore], () => {
        if (!settings.store.typingIndicator) return "";
        const me = UserStore.getCurrentUser()?.id;
        return Object.keys(TypingStore.getTypingUsers(channelId)).filter(id => id !== me).join();
    }, [channelId]);
}

function useDraft(channelId: string) {
    return useStateFromStores([DraftStore, SelectedChannelStore], () => {
        if (!settings.store.drafts || SelectedChannelStore.getChannelId() === channelId) return "";
        return DraftStore.getDraft(channelId, DraftType.ChannelMessage)?.trim() ?? "";
    }, [channelId]);
}

function useCallInfo(channelId: string): CallInfo {
    return useStateFromStores([CallStore, VoiceStateStore], () => {
        if (!settings.store.callIndicator || !CallStore.isCallActive(channelId)) {
            return { active: false, startedAt: 0, participants: 0 };
        }
        const messageId = CallStore.getMessageId(channelId);
        const participants = Object.keys(VoiceStateStore.getVoiceStatesForChannel(channelId) ?? {}).length;
        return {
            active: true,
            startedAt: messageId ? SnowflakeUtils.extractTimestamp(messageId) : 0,
            participants
        };
    }, [channelId], (a, b) => a.active === b.active && a.startedAt === b.startedAt && a.participants === b.participants);
}

function useUnread(channelId: string) {
    return useStateFromStores([ReadStateStore], () => ({
        unread: ReadStateStore.hasUnread(channelId),
        count: Math.max(ReadStateStore.getUnreadCount(channelId), ReadStateStore.getMentionCount(channelId)),
        mentions: ReadStateStore.getMentionCount(channelId)
    }), [channelId], (a, b) => a.unread === b.unread && a.count === b.count && a.mentions === b.mentions);
}

const EmojiImage = ({ emoji }: { emoji: ReactionEmoji; }) => emoji.id && isSnowflake(emoji.id)
    ? <img className={cl("emoji")} src={IconUtils.getEmojiURL({ id: emoji.id, animated: emoji.animated, size: 32 })} alt={`:${emoji.name}:`} />
    : <>{emoji.name}</>;

function repliesTo(message: Message, userId: string | undefined) {
    return message.type === MessageType.REPLY
        && ReferencedMessageStore.getMessageByReference(message.messageReference)?.message?.author.id === userId;
}

function UnreadBadge({ count, mentions }: { count: number; mentions: number; }) {
    if (!settings.store.unreadCount || count <= 0) return null;
    const capped = count > 99 ? "99+" : String(count);
    const hasMention = mentions > 0;
    return <span
        className={cl("count", { "count-mention": hasMention })}
        aria-label={hasMention ? `${capped} unread mentions` : `${capped} unread messages`}
    >
        {hasMention ? `@${capped}` : capped}
    </span>;
}

function TypingDots() {
    return <span className={cl("dots")} aria-hidden="true">
        <span className={cl("dot")} />
        <span className={cl("dot")} />
        <span className={cl("dot")} />
    </span>;
}

function TypingLine({ channel, ids }: { channel: Channel; ids: string[]; }) {
    const { count, mentions } = useUnread(channel.id);
    const isGroup = channel.isMultiUserDM();
    const showAvatars = settings.store.senderAvatars || isGroup;
    const users = ids.slice(0, 2).map(id => UserStore.getUser(id)).filter((u): u is User => Boolean(u));
    const first = typingName(ids[0]);
    const second = ids[1] ? typingName(ids[1]) : null;

    return <div className={classes(ActivityClasses.container, ActivityClasses.textXs, cl("preview", "typing"))}>
        {showAvatars && users.length > 0 && <span className={cl("typing-avatars")}>
            {users.map(u => <img key={u.id} className={cl("typing-avatar")} src={IconUtils.getUserAvatarURL(u, false, 16)} alt="" />)}
        </span>}
        <span className={cl("typing-body")}>
            {isGroup && <>
                <bdi className={cl("typing-name")}>{first}</bdi>
                {ids.length === 2 && second && <>
                    <span className={cl("typing-sep")}>,</span>
                    <bdi className={cl("typing-name")}>{second}</bdi>
                </>}
                {ids.length > 2 && <span className={cl("typing-more")}>+{ids.length - 1}</span>}
            </>}
            <span className={cl("typing-verb")}>typing</span>
        </span>
        <span className={cl("status-tail")}>
            <TypingDots />
            <UnreadBadge count={count} mentions={mentions} />
        </span>
    </div>;
}

function CallLine({ channelId, info }: { channelId: string; info: CallInfo; }) {
    const { count, mentions } = useUnread(channelId);
    const elapsed = info.startedAt > 0 ? formatRelativeTime(info.startedAt) : null;

    return <div className={classes(ActivityClasses.container, ActivityClasses.textXs, cl("preview", "call"))}>
        <span className={cl("call-badge")} aria-hidden="true">
            <span className={cl("call-dot")} />
            <svg width={11} height={11} viewBox="0 0 24 24"><path fill="currentColor" d={CALL_ICON} /></svg>
        </span>
        <span className={classes(ActivityClasses.truncated, cl("call-text"))}>
            <span>In call</span>
            {elapsed && <span className={cl("call-meta")}> · {elapsed}</span>}
            {info.participants > 0 && <span className={cl("call-meta")}> · {info.participants}</span>}
        </span>
        <UnreadBadge count={count} mentions={mentions} />
    </div>;
}

function DraftLine({ channelId, draft }: { channelId: string; draft: string; }) {
    const { count, mentions } = useUnread(channelId);

    return <div className={classes(ActivityClasses.container, ActivityClasses.textXs, cl("preview", "draft-row"))}>
        <span className={cl("draft-chip")}>Draft</span>
        <span className={ActivityClasses.truncated}>{Parser.parseInlineReply(draft)}</span>
        <UnreadBadge count={count} mentions={mentions} />
    </div>;
}

function FullMessageCard({ message, authorName, raw, summary, showMedia }: { message: Message; authorName: string; raw: string; summary: string; showMedia: boolean; }) {
    const timestamp = SnowflakeUtils.extractTimestamp(message.id);
    return <div className={cl("tooltip-card")}>
        <div className={cl("tooltip-head")}>
            <img className={cl("tooltip-avatar")} src={IconUtils.getUserAvatarURL(message.author, false, 32)} alt="" />
            <bdi className={cl("tooltip-author")}>{authorName}</bdi>
            <span className={cl("tooltip-time")}>{formatExactTimestamp(timestamp)}</span>
        </div>
        {raw && <div className={cl("tooltip-body")}>
            {raw}
            {message.editedTimestamp && <span className={cl("edited")}> (edited)</span>}
        </div>}
        {showMedia && <FullCardMedia message={message} />}
        {summary && <div className={cl("tooltip-meta")}>{summary}</div>}
    </div>;
}

function TurnCue({ acknowledged }: { acknowledged: boolean; }) {
    return <span
        className={cl("turn", { "turn-ack": acknowledged })}
        aria-label={acknowledged ? "Your message received a reaction" : "You sent the last message"}
        title={acknowledged ? "They reacted to your last message" : "You sent the last message"}
    >
        <svg width={11} height={11} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.3} strokeLinecap="round" strokeLinejoin="round">
            <path d={acknowledged ? ACK_ICON : OUTBOUND_ICON} />
        </svg>
    </span>;
}

function MessageLine({ channel, user, message }: { channel: Channel; user: User | null | undefined; message: Message; }) {
    const { unread, count, mentions } = useUnread(channel.id);
    const translation = useTranslation(message.id);
    const voiceNote = getVoiceNote(message);
    const voiceState = useVoiceState(voiceNote ? message.id : "");
    const line = useRef<HTMLSpanElement>(null);

    useEffect(() => {
        if (line.current) return markKeywords(line.current);
    });

    const smynName = isPluginEnabled(showMeYourName.name)
        ? showMeYourName.getTypingMemberListProfilesReactionsVoiceNameText({ user: user ?? message.author, type: "membersList" })
        : null;

    const content = getMessageContent(message);
    if (!content) return null;

    const { senderAvatars, boldUnread, turnIndicator, fullTextTooltip, jumpToMessage, blurPreviews, thumbnails } = settings.store;
    const me = UserStore.getCurrentUser()?.id;
    const mine = message.author.id === me;
    const blocked = !mine && RelationshipStore.isBlockedOrIgnored(message.author.id);
    const reaction = mine ? reactionOn(message) : null;
    const authorName = authorNameOf(message, smynName);
    const raw = blocked ? "" : (translation ?? plainText(message));
    const summary = blocked || !message.content ? "" : attachmentSummary(message);
    const Icon = content.icon && !blocked && !reaction ? Icons[content.icon] : null;
    const canJump = jumpToMessage && isSnowflake(channel.id) && isSnowflake(message.id);

    const jump = (e: React.SyntheticEvent) => {
        if (!canJump) return;
        e.preventDefault();
        e.stopPropagation();
        NavigationRouter.transitionTo(`/channels/@me/${channel.id}/${message.id}`);
    };

    const isGroup = channel.isMultiUserDM();
    const showOutboundGlyph = turnIndicator && mine && !content.missed && !content.action;
    const named = isGroup || (mine && !showOutboundGlyph);

    const authorPrefix = content.missed ? null
        : content.action ? <><bdi className={cl("author")}>{authorName}</bdi>{" "}</>
            : repliesTo(message, me) ? (named ? <><bdi className={cl("author")}>{authorName}</bdi> replied: </> : <>Replied to you: </>)
                : !named ? null
                    : content.verb ? <><bdi className={cl("author")}>{authorName}</bdi>{" "}</>
                        : <><bdi className={cl("author")}>{authorName}</bdi>: </>;

    const liveVoiceLabel = voiceNote && voiceState.active
        ? `Voice · ${formatDuration(voiceState.currentTime)} / ${formatDuration(voiceState.duration || voiceNote.durationSecs)}`
        : null;

    const body = blocked ? "Blocked message"
        : liveVoiceLabel ? <span className={cl("voice-live")}>{liveVoiceLabel}</span>
            : reaction ? <><bdi className={cl("author")}>{reaction.userId ? displayName(reaction.userId) : "Reacted"}</bdi>{reaction.userId ? " reacted " : " "}<EmojiImage emoji={reaction.emoji} /></>
                : <>
                    {authorPrefix}{translation ?? content.text}
                    {message.editedTimestamp && !content.action && <span className={cl("edited")}> (edited)</span>}
                </>;

    return (
        <Tooltip
            text={<FullMessageCard message={message} authorName={authorName} raw={raw} summary={summary} showMedia={thumbnails} />}
            shouldShow={fullTextTooltip && !blocked && Boolean(raw || summary)}
        >
            {tooltipProps => (
                <div
                    {...tooltipProps}
                    className={classes(
                        ActivityClasses.container,
                        ActivityClasses.textXs,
                        cl("preview", {
                            unread: boldUnread && unread,
                            mentioned: (message.mentioned || mentions > 0) && !mine && !blocked,
                            missed: content.missed,
                            stale: isStale(SnowflakeUtils.extractTimestamp(message.id)),
                            blurred: blurPreviews,
                            jumpable: canJump,
                            "voice-active": voiceState.active
                        })
                    )}
                    role={canJump ? "link" : undefined}
                    tabIndex={canJump ? 0 : undefined}
                    aria-label={canJump ? `Jump to last message from ${authorName}` : undefined}
                    onClick={canJump ? e => jump(e) : tooltipProps.onClick}
                    onKeyDown={canJump ? e => e.key === "Enter" && jump(e) : undefined}
                >
                    {turnIndicator && !mine && !blocked && unread && <span className={cl("awaiting")} aria-hidden="true" />}
                    {showOutboundGlyph && <TurnCue acknowledged={Boolean(reaction)} />}
                    {senderAvatars && !blocked && <img className={cl("avatar")} src={IconUtils.getUserAvatarURL(message.author, false, 16)} alt="" />}
                    {!blocked && !reaction && content.media}
                    <span ref={line} className={ActivityClasses.truncated}>{body}</span>
                    {Icon && (
                        <span className={cl("icon")}>
                            <Icon size="xxs" className={ActivityClasses.icon} />
                        </span>
                    )}
                    <UnreadBadge count={count} mentions={mentions} />
                    {voiceState.active && <span className={cl("voice-track")} style={{ transform: `scaleX(${voiceState.progress})` }} aria-hidden="true" />}
                </div>
            )}
        </Tooltip>
    );
}

function showsActivity(message: Message | undefined) {
    switch (settings.store.activityRule) {
        case "message": return !message;
        case "activity": return true;
        default: return !message || Date.now() - SnowflakeUtils.extractTimestamp(message.id) > ONE_HOUR_MS;
    }
}

function previewOf({ channel, user }: PrivateChannelProps, message: Message | undefined, typing: string, draft: string, callInfo: CallInfo) {
    if (callInfo.active) return <CallLine channelId={channel.id} info={callInfo} />;

    if (typing) {
        const ids = typing.split(",");
        return <TypingLine channel={channel} ids={ids} />;
    }

    if (draft) return <DraftLine channelId={channel.id} draft={draft} />;

    if (channel.isSystemDM()) return <>Official Discord Message</>;
    if (message) return <MessageLine channel={channel} user={user} message={message} />;
    if (channel.isMultiUserDM()) return <>{channel.recipients.length + 1} Members</>;
    return null;
}

export function SubText(props: PrivateChannelProps) {
    const { channel, user, activities, status, applicationStream, voiceChannel } = props;
    const { hideMuted, hideInStreamerMode, activityRule, previewLines } = settings.use([
        "hideMuted", "hideInStreamerMode", "activityRule", "previewLines", "senderAvatars", "boldUnread", "unreadCount",
        "turnIndicator", "fullTextTooltip", "jumpToMessage", "blurPreviews", "keywords", "staleAfter", "thumbnails",
        "drafts", "typingIndicator", "callIndicator"
    ]);

    const message = useLastMessage(channel.id);
    const typing = useTyping(channel.id);
    const draft = useDraft(channel.id);
    const callInfo = useCallInfo(channel.id);
    const streamerHidden = useStateFromStores([StreamerModeStore], () => StreamerModeStore.hidePersonalInformation);
    const isMuted = useStateFromStores([UserGuildSettingsStore], () => UserGuildSettingsStore.isChannelMuted(null!, channel.id), [channel.id]);

    const hasActivity = hasRelevantActivity({ activities, status, applicationStream, voiceChannel });
    useMinute(callInfo.active || settings.store.staleAfter > 0 || (hasActivity && activityRule === "switch"));

    const activity = hasActivity
        ? <ActivityText user={user} activities={activities} voiceChannel={voiceChannel} applicationStream={applicationStream} />
        : null;

    const hidden = (hideMuted && isMuted) || (hideInStreamerMode && streamerHidden);
    if (hidden) return activity;

    const urgent = Boolean(callInfo.active || typing || draft);
    if (!urgent && hasActivity && showsActivity(message)) return activity;

    const preview = previewOf(props, message, typing, draft, callInfo);
    const activityIcons = getActivityIcons(activities, user);

    return (
        <div className={classes(PrivateChannelClasses.subtext, previewLines === "2" && cl("two-lines"))}>
            {activityIcons
                ? <div className={cl("activity-row")}>{preview}{activityIcons}</div>
                : preview}
        </div>
    );
}

export function Decorator({ channel }: { channel: Channel; }) {
    const { hideMuted, hideInStreamerMode, timestampStyle, boldUnread } = settings.use([
        "hideMuted", "hideInStreamerMode", "timestampStyle", "boldUnread"
    ]);
    const lastMessage = useLastMessage(channel.id);
    const { unread } = useUnread(channel.id);
    const streamerHidden = useStateFromStores([StreamerModeStore], () => StreamerModeStore.hidePersonalInformation);
    const isMuted = useStateFromStores([UserGuildSettingsStore], () => UserGuildSettingsStore.isChannelMuted(null!, channel.id), [channel.id]);
    const isChannelPinned = useStateFromStores([UserGuildSettingsStore], () => UserGuildSettingsStore.isMessagesFavorite(channel.id), [channel.id]);
    useMinute(Boolean(lastMessage) && timestampStyle !== "date");

    if ((hideMuted && isMuted) || (hideInStreamerMode && streamerHidden)) return null;

    const isFavoritesEnabled = ExperimentStore.getUserExperimentBucket("2026-01-favorites-server") > 0;
    const timestamp = lastMessage ? SnowflakeUtils.extractTimestamp(lastMessage.id) : 0;

    return <>
        {isMuted && <Tooltip text={muteDescription(channel.id)}>
            {tip => (
                <span {...tip} className={cl("muted-mark")} aria-label="Conversation muted">
                    <svg width={11} height={11} viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d={MUTED_BELL_ICON} /></svg>
                </span>
            )}
        </Tooltip>}
        {lastMessage && <Tooltip text={formatExactTimestamp(timestamp)}>
            {tooltipProps => (
                <span
                    {...tooltipProps}
                    className={cl(
                        isFavoritesEnabled || isChannelPinned ? "timestamp-favorites" : "timestamp",
                        {
                            "timestamp-unread": boldUnread && unread && !isMuted,
                            "timestamp-muted": isMuted
                        }
                    )}
                >
                    {formatTimestamp(timestamp)}
                </span>
            )}
        </Tooltip>}
    </>;
}
