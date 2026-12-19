/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isPluginEnabled } from "@api/PluginManager";
import { Settings, SettingsStore } from "@api/Settings";
import NoReplyMentionPlugin from "@plugins/noReplyMention";
import { openCategoryModal } from "@plugins/pinDms/components/CreateCategoryModal";
import { addChannelToCategory, currentUserCategories, isPinned, removeChannelFromCategory } from "@plugins/pinDms/data";
import { translate } from "@plugins/translate/utils";
import { copyToClipboard } from "@utils/clipboard";
import { classNameFactory } from "@utils/css";
import { openPrivateChannel, openUserProfile, sendMessage } from "@utils/discord";
import { makeLazy } from "@utils/lazy";
import { Logger } from "@utils/Logger";
import { Channel, Emoji, Message } from "@vencord/discord-types";
import { CloudUploadPlatform } from "@vencord/discord-types/enums";
import { findByCodeLazy, findByPropsLazy, findComponentByCodeLazy } from "@webpack";
import { Alerts, CloudUploader, Constants, createRoot, DraftActions, DraftStore, DraftType, EmojiStore, FluxDispatcher, IconUtils, MessageActions, MessageStore, NavigationRouter, Popout, React, ReadStateStore, ReadStateUtils, RelationshipStore, RestAPI, SelectedChannelStore, showToast, SnowflakeUtils, StreamerModeStore, Tooltip, TypingStore, useEffect, useLayoutEffect, useRef, UserGuildSettingsStore, UserStore, useState, useStateFromStores } from "@webpack/common";
import type { Root } from "react-dom/client";

import { computeRemindTime, ContextMediaGallery, displayName, formatDuration, formatRelativeTime, getMessageContent, getVoiceNote, isSnowflake, isTrustedDiscordMediaUrl, plainText, REMIND_CHOICES, RemindChoiceId } from "./content";
import { clearTranslation, loadRecent, onSessionReset, setTranslation, toggleVoiceNote, useLastMessage, useTranslation, useVoiceState } from "./hooks";
import { settings } from "./settings";

const cl = classNameFactory("vc-message-peek-");
const logger = new Logger("MessagePeek");
const getHearthColors = makeLazy(() => React.createContext<React.CSSProperties>({}));

const ReactionEmojiPicker = findComponentByCodeLazy<any>("showAddEmojiButton:", "pickerIntention:", "messageId:");
const ChannelTextArea = findComponentByCodeLazy<any>("editorClassName", "CHANNEL_TEXT_AREA");
const ChatInputTypes = findByPropsLazy("FORM", "USER_PROFILE_REPLY");
const MessageParser = findByPropsLazy("parse", "parsePreprocessor", "unparse");
const ChannelSettingsActions = findByPropsLazy("updateChannelOverrideSettings");
const PrivateChannelActions = findByPropsLazy("closePrivateChannel");
const markUnread = findByCodeLazy("Marking unread", ".atPreviousMillisecond(");

const CONTEXT_SIZE = 5;
const QUICK_REACTIONS = 5;
const MAX_PENDING_FILES = 10;
const UNDO_TIMEOUT_MS = 7000;

const MUTE_PRESETS: readonly { label: string; toast: string; seconds: number; }[] = [
    { label: "15m", toast: "Muted for 15 minutes", seconds: 900 },
    { label: "1h", toast: "Muted for 1 hour", seconds: 3600 },
    { label: "8h", toast: "Muted for 8 hours", seconds: 28800 },
    { label: "24h", toast: "Muted for 24 hours", seconds: 86400 },
    { label: "Forever", toast: "Muted until turned back on", seconds: -1 }
];

interface EmojiSelectPayload {
    id?: string | null;
    name?: string | null;
    optionallyDiverseSequence?: string;
}

interface PendingAttachment {
    id: string;
    file: File;
    previewUrl: string | null;
}

interface UndoCloseState {
    key: number;
    recipientId: string;
    title: string;
    avatar?: string;
    wasSelected: boolean;
}

let undoHost: HTMLDivElement | null = null;
let undoRoot: Root | null = null;
let undoTimer: ReturnType<typeof setTimeout> | undefined;
let undoSeq = 0;

function dismissUndoToast() {
    clearTimeout(undoTimer);
    undoTimer = undefined;
    undoRoot?.render(null);
}

export function destroyUndoToast() {
    dismissUndoToast();
    undoRoot?.unmount();
    undoHost?.remove();
    undoRoot = null;
    undoHost = null;
}

function UndoToast({ state }: { state: UndoCloseState; }) {
    const streamerHidden = useStateFromStores([StreamerModeStore], () => StreamerModeStore.hidePersonalInformation);
    const label = streamerHidden ? "Closed DM" : `Closed ${state.title}`;

    return <div key={state.key} className={cl("undo-toast")} role="status" aria-live="polite">
        {!streamerHidden && state.avatar && <img className={cl("undo-avatar")} src={state.avatar} alt="" />}
        <span className={cl("undo-text")}>{label}</span>
        <button
            type="button"
            className={cl("undo-btn")}
            onClick={() => {
                const { recipientId, wasSelected } = state;
                dismissUndoToast();
                if (!isSnowflake(recipientId)) return;
                void Promise.resolve(openPrivateChannel(recipientId, wasSelected)).catch(() => {
                    showToast({ text: "Could not reopen that conversation", variant: "critical" });
                });
            }}
        >
            Undo
        </button>
        <button
            type="button"
            className={cl("undo-dismiss")}
            aria-label="Dismiss undo notice"
            onClick={dismissUndoToast}
        >
            <svg width={12} height={12} viewBox="0 0 24 24"><path fill="currentColor" d={CLOSE_ICON} /></svg>
        </button>
        <span className={cl("undo-bar")} style={{ animationDuration: `${UNDO_TIMEOUT_MS}ms` }} aria-hidden="true" />
    </div>;
}

function showCloseUndo(state: Omit<UndoCloseState, "key">) {
    if (!undoHost?.isConnected) {
        undoHost = document.createElement("div");
        undoHost.className = cl("undo-host");
        document.body.appendChild(undoHost);
        undoRoot = createRoot(undoHost);
    }

    clearTimeout(undoTimer);
    const key = ++undoSeq;
    undoRoot!.render(<UndoToast state={{ ...state, key }} />);
    undoTimer = setTimeout(dismissUndoToast, UNDO_TIMEOUT_MS);
}

onSessionReset(destroyUndoToast);

function emojiValue(emoji: EmojiSelectPayload | null) {
    if (!emoji) return "";
    if (emoji.id && emoji.name && isSnowflake(emoji.id)) return `${emoji.name}:${emoji.id}`;
    return emoji.optionallyDiverseSequence?.trim() || emoji.name?.trim() || "";
}

function hasReacted(message: Message, emoji: EmojiSelectPayload | null) {
    if (!emoji || !message.reactions?.length) return false;
    const unicode = emoji.optionallyDiverseSequence?.trim() || emoji.name?.trim();
    return message.reactions.some(reaction => {
        if (!reaction.me) return false;
        if (emoji.id) return reaction.emoji.id === emoji.id;
        return !reaction.emoji.id && Boolean(unicode) && reaction.emoji.name === unicode;
    });
}

function stop(e: React.SyntheticEvent) {
    e.preventDefault();
    e.stopPropagation();
}

function contain(e: React.SyntheticEvent) {
    e.stopPropagation();
}

function defaultMention(message: Message | null | undefined): boolean {
    if (!message) return true;
    if (isPluginEnabled("NoReplyMention")) {
        try {
            return Boolean(NoReplyMentionPlugin.shouldMention(message, false));
        } catch {
            return true;
        }
    }
    return true;
}

function parseSnippets(): string[] {
    const raw = settings.store.quickSnippets ?? "";
    return raw.split(",").map(part => part.trim()).filter(Boolean).slice(0, 8);
}

function usePinState(channelId: string) {
    const enabled = isPluginEnabled("PinDMs");
    const [pinned, setPinned] = useState(() => enabled && isPinned(channelId));
    const [categories, setCategories] = useState(() => enabled ? [...currentUserCategories] : []);

    useEffect(() => {
        if (!enabled) {
            setPinned(false);
            setCategories([]);
            return;
        }
        const sync = () => {
            setPinned(isPinned(channelId));
            setCategories([...currentUserCategories]);
        };
        sync();
        SettingsStore.addChangeListener("plugins.PinDMs.userBasedCategoryList", sync);
        return () => SettingsStore.removeChangeListener("plugins.PinDMs.userBasedCategoryList", sync);
    }, [channelId, enabled]);

    return { enabled, pinned, categories };
}

export function muteDescription(channelId: string) {
    const until = UserGuildSettingsStore.getChannelMuteConfig(null, channelId)?.end_time;
    if (!until) return "Muted until turned back on";
    const end = new Date(until);
    const dateStyle = end.toDateString() === new Date().toDateString() ? undefined : "short";
    return `Muted until ${end.toLocaleString(undefined, { dateStyle, timeStyle: "short" })}`;
}

function setChannelMute(channelId: string, seconds: number, toastText: string) {
    if (!isSnowflake(channelId)) return;
    if (seconds === 0) {
        ChannelSettingsActions.updateChannelOverrideSettings(null, channelId, { muted: false });
        showToast({ text: toastText });
        return;
    }

    ChannelSettingsActions.updateChannelOverrideSettings(null, channelId, {
        muted: true,
        mute_config: {
            selected_time_window: seconds,
            end_time: seconds === -1 ? null : new Date(Date.now() + seconds * 1000).toISOString()
        }
    });
    showToast({ text: toastText });
}

function toggleReaction(channel: Channel, message: Message, emoji: EmojiSelectPayload | null) {
    const value = emojiValue(emoji);
    if (!value || !isSnowflake(channel.id) || !isSnowflake(message.id)) return;

    const removing = hasReacted(message, emoji);
    const request = removing
        ? RestAPI.del({ url: Constants.Endpoints.REACTION(channel.id, message.id, value, "@me") })
        : RestAPI.put({ url: Constants.Endpoints.REACTION(channel.id, message.id, value, "@me") });

    request.catch(err => {
        logger.error("could not update reaction", err);
        showToast({ text: removing ? "Could not remove that reaction" : "Could not add that reaction", variant: "critical" });
    });
}

const richOf = (text: string) => text.split("\n").map(line => ({ type: "line", children: [{ text: line }] }));

const nameOf = (message: Message) => message.author.id === UserStore.getCurrentUser()?.id ? "You" : displayName(message.author.id);

function channelTitle(channel: Channel) {
    if (channel.name) return channel.name;
    const names = (channel.recipients ?? []).map(displayName);
    return names.length ? names.join(", ") : "Direct Message";
}

function channelAvatar(channel: Channel) {
    if (channel.isMultiUserDM()) {
        return channel.icon ? IconUtils.getChannelIconURL({ id: channel.id, icon: channel.icon, size: 32 }) : undefined;
    }
    const recipient = channel.recipients?.[0] ? UserStore.getUser(channel.recipients[0]) : undefined;
    return recipient ? IconUtils.getUserAvatarURL(recipient, false, 32) : undefined;
}

function ContextVoicePlayer({ messageId, url, durationSecs }: { messageId: string; url: string; durationSecs: number; }) {
    const state = useVoiceState(messageId);
    const total = state.duration || durationSecs;
    const timeLabel = state.active
        ? `${formatDuration(state.currentTime)} / ${formatDuration(total)}`
        : formatDuration(total);

    return <div className={cl("voice-pill", { "voice-pill-active": state.active })}>
        <button
            type="button"
            className={cl("voice-btn", { "action-on": state.playing })}
            aria-label={state.playing ? "Pause voice message" : "Play voice message"}
            disabled={state.loading}
            onClick={e => {
                stop(e);
                void toggleVoiceNote(messageId, url, durationSecs);
            }}
        >
            <span className={cl("icon-swap", { "icon-swap-done": state.playing })} aria-hidden="true">
                <svg className={cl("icon-swap-a")} width={12} height={12} viewBox="0 0 24 24"><path fill="currentColor" d={PLAY_ICON} /></svg>
                <svg className={cl("icon-swap-b")} width={12} height={12} viewBox="0 0 24 24"><path fill="currentColor" d={PAUSE_ICON} /></svg>
            </span>
        </button>
        <span className={cl("voice-bar")}>
            <span className={cl("voice-bar-fill")} style={{ transform: `scaleX(${state.progress})` }} />
        </span>
        <span className={cl("voice-time")}>{timeLabel}</span>
    </div>;
}

function ContextRowReact({ channel, message, onModalOpen }: { channel: Channel; message: Message; onModalOpen(open: boolean): void; }) {
    const trigger = useRef<HTMLButtonElement>(null);
    const [open, setOpen] = useState(false);

    const toggle = (next: boolean) => {
        setOpen(next);
        onModalOpen(next);
    };

    return <Popout
        position="left"
        align="center"
        targetElementRef={trigger}
        shouldShow={open}
        onRequestClose={() => toggle(false)}
        renderPopout={() => <div onClick={contain} onMouseDown={contain}><ReactPicker channel={channel} message={message} close={() => toggle(false)} /></div>}
    >
        {() => <Tooltip text="React">
            {tip => <button
                {...tip}
                ref={trigger}
                type="button"
                className={cl("context-tool")}
                aria-label="React to message"
                aria-expanded={open}
                onClick={e => {
                    stop(e);
                    toggle(!open);
                }}
            >
                <Glyph path={REACT_PATH} size={16} />
            </button>}
        </Tooltip>}
    </Popout>;
}

interface ContextProps {
    channel: Channel;
    replyTargetId: string | null;
    editingId: string | null;
    onPickTarget(message: Message): void;
    onEditMessage(message: Message): void;
    onDeleteMessage(message: Message): void;
    onOverlayToggle(open: boolean): void;
}

function Context({ channel, replyTargetId, editingId, onPickTarget, onEditMessage, onDeleteMessage, onOverlayToggle }: ContextProps) {
    const scroller = useRef<HTMLDivElement>(null);
    const me = UserStore.getCurrentUser()?.id;
    const [revealedBlocked, setRevealedBlocked] = useState<Record<string, boolean>>({});
    const messages = useStateFromStores(
        [MessageStore],
        () => (MessageStore.getMessages(channel.id)?._array ?? []).slice(-CONTEXT_SIZE),
        [channel.id],
        (a, b) => a.length === b.length && a.every((message, i) => message === b[i])
    );

    const [state, setState] = useState<"loading" | "ready" | "error">(() => messages.length >= CONTEXT_SIZE ? "ready" : "loading");

    const fetchContext = () => {
        setState("loading");
        void loadRecent(channel.id, CONTEXT_SIZE).then(ok => {
            setState(ok ? "ready" : "error");
        });
    };

    useEffect(() => {
        if (messages.length < CONTEXT_SIZE) fetchContext();
        else setState("ready");
    }, [channel.id]);

    useEffect(() => {
        const el = scroller.current;
        if (el) el.scrollTop = el.scrollHeight;
    }, [messages.length, channel.id]);

    if (state === "loading" && !messages.length) {
        return <div className={cl("context-state")} role="status">Loading recent messages…</div>;
    }

    if (state === "error" && !messages.length) {
        return <div className={cl("context-state", "context-error")} role="alert">
            <span>Could not load recent messages.</span>
            <button type="button" className={cl("retry")} onClick={fetchContext}>Retry</button>
        </div>;
    }

    if (!messages.length) {
        return <div className={cl("context-state")}>No messages yet. Write the first one below.</div>;
    }

    return <div ref={scroller} className={cl("context")}>
        {messages.map(message => {
            const mine = message.author.id === me;
            const isBlocked = !mine && RelationshipStore.isBlockedOrIgnored(message.author.id);
            const shownBlocked = isBlocked && !revealedBlocked[message.id];

            if (shownBlocked) {
                return <div key={message.id} className={cl("context-row", "context-row-blocked")}>
                    <span className={cl("context-blocked-label")}>Blocked message</span>
                    <button
                        type="button"
                        className={cl("retry")}
                        onClick={() => setRevealedBlocked(prev => ({ ...prev, [message.id]: true }))}
                    >
                        Show
                    </button>
                </div>;
            }

            const content = getMessageContent(message);
            if (!content) return null;
            const selected = replyTargetId === message.id && editingId !== message.id;
            const editing = editingId === message.id;
            const author = nameOf(message);
            const ts = formatRelativeTime(SnowflakeUtils.extractTimestamp(message.id));
            const voice = getVoiceNote(message);
            const canEdit = mine && !voice && !content.action && typeof message.content === "string";

            return <div key={message.id} className={cl("context-row", { "context-item-selected": selected, "context-item-editing": editing })}>
                <button
                    type="button"
                    className={cl("context-item")}
                    aria-pressed={selected}
                    aria-label={selected ? `Clear reply to ${author}` : `Reply to ${author}`}
                    onClick={() => onPickTarget(message)}
                >
                    <img className={cl("context-avatar")} src={IconUtils.getUserAvatarURL(message.author, false, 32)} alt="" />
                    <span className={cl("context-content")}>
                        <span className={cl("context-meta")}>
                            <bdi className={cl("context-name")}>{author}</bdi>
                            <span className={cl("context-time")}>{ts}</span>
                        </span>
                        {!voice && <span className={cl("context-text")}>{content.text}</span>}
                    </span>
                </button>
                <div className={cl("context-tools")}>
                    <ContextRowReact channel={channel} message={message} onModalOpen={onOverlayToggle} />
                    {canEdit && <Tooltip text={editing ? "Cancel edit" : "Edit message"}>
                        {tip => <button
                            {...tip}
                            type="button"
                            className={cl("context-tool", { "context-tool-on": editing })}
                            aria-label={editing ? "Cancel editing" : "Edit message"}
                            onClick={e => {
                                stop(e);
                                onEditMessage(message);
                            }}
                        >
                            <Glyph path={EDIT_ICON} size={16} />
                        </button>}
                    </Tooltip>}
                    {mine && <Tooltip text="Delete message">
                        {tip => <button
                            {...tip}
                            type="button"
                            className={cl("context-tool", "context-tool-danger")}
                            aria-label="Delete message"
                            onClick={e => {
                                stop(e);
                                onDeleteMessage(message);
                            }}
                        >
                            <Glyph path={DELETE_ICON} size={16} />
                        </button>}
                    </Tooltip>}
                </div>
                {voice && <ContextVoicePlayer messageId={message.id} url={voice.url} durationSecs={voice.durationSecs} />}
                <ContextMediaGallery message={message} />
            </div>;
        })}
    </div>;
}

function MutePicker({ channelId, close }: { channelId: string; close: () => void; }) {
    const colors = React.useContext(getHearthColors());
    return <div
        style={colors}
        className={cl("mute-picker")}
        role="toolbar"
        aria-label="Mute conversation duration"
        onKeyDown={e => {
            if (e.key === "Escape") {
                stop(e);
                close();
            }
        }}
    >
        <span className={cl("mute-picker-label")}>Mute</span>
        {MUTE_PRESETS.map(preset => (
            <button
                key={preset.seconds}
                type="button"
                className={cl("mute-chip")}
                onClick={() => {
                    setChannelMute(channelId, preset.seconds, preset.toast);
                    close();
                }}
            >
                {preset.label}
            </button>
        ))}
    </div>;
}

function MuteControl({ channelId, className, onToggle }: { channelId: string; className: string; onToggle?: (open: boolean) => void; }) {
    const isMuted = useStateFromStores([UserGuildSettingsStore], () => UserGuildSettingsStore.isChannelMuted(null!, channelId), [channelId]);

    if (isMuted) {
        return <Tooltip text="Unmute conversation">
            {tip => <button
                {...tip}
                type="button"
                className={`${className} ${cl("action-muted")}`}
                aria-label="Unmute conversation"
                aria-pressed
                onClick={e => {
                    stop(e);
                    setChannelMute(channelId, 0, "Unmuted conversation");
                }}
            >
                <Glyph path={MUTED_PATH} />
            </button>}
        </Tooltip>;
    }

    return <PopoutAction
        label="Mute conversation"
        icon={BELL_ICON}
        className={className}
        onToggle={onToggle ?? (() => { })}
        renderPopout={close => <MutePicker channelId={channelId} close={close} />}
    />;
}

function PinControl({ channel, className, onDone, onBusy }: { channel: Channel; className: string; onDone?: () => void; onBusy?: (busy: boolean) => void; }) {
    const colors = React.useContext(getHearthColors());
    const { enabled, pinned, categories } = usePinState(channel.id);
    const trigger = useRef<HTMLButtonElement>(null);
    const [open, setOpen] = useState(false);

    if (!enabled) return null;

    const setShown = (next: boolean) => {
        setOpen(next);
        onBusy?.(next);
    };

    const unpin = () => {
        removeChannelFromCategory(channel.id);
        FluxDispatcher.dispatch({ type: "FRIENDS_LIST_TEAR_DOWN" });
        showToast({ text: "Unpinned DM" });
        onDone?.();
    };

    const pinTo = (categoryId: string, categoryName: string) => {
        addChannelToCategory(channel.id, categoryId);
        FluxDispatcher.dispatch({ type: "FRIENDS_LIST_TEAR_DOWN" });
        showToast({ text: `Pinned to ${categoryName}`, variant: "success" });
        onDone?.();
    };

    if (pinned || categories.length <= 1) {
        const label = pinned ? "Unpin DM" : categories.length === 1 ? `Pin to ${categories[0].name}` : "Pin DM";
        return <Tooltip text={label}>
            {tip => <button
                {...tip}
                type="button"
                className={`${className}${pinned ? ` ${cl("action-pin")}` : ""}`}
                aria-label={label}
                aria-pressed={pinned}
                onClick={e => {
                    stop(e);
                    if (pinned) {
                        unpin();
                    } else if (categories.length === 1) {
                        pinTo(categories[0].id, categories[0].name);
                    } else {
                        onDone?.();
                        onBusy?.(true);
                        openCategoryModal(null, channel.id);
                        setTimeout(() => onBusy?.(false), 300);
                    }
                }}
            >
                <Glyph path={PIN_ICON} />
                {onDone && <span>{label}</span>}
            </button>}
        </Tooltip>;
    }

    return <Popout
        position="bottom"
        align="right"
        targetElementRef={trigger}
        shouldShow={open}
        onRequestClose={() => setShown(false)}
        renderPopout={() => <div style={colors} className={cl("mute-picker")} role="toolbar" aria-label="Pin DM category" onClick={contain} onMouseDown={contain}>
            <span className={cl("mute-picker-label")}>Pin</span>
            {categories.map(cat => (
                <button
                    key={cat.id}
                    type="button"
                    className={cl("mute-chip")}
                    onClick={() => {
                        pinTo(cat.id, cat.name);
                        setShown(false);
                    }}
                >
                    <span className={cl("pin-dot")} style={{ background: `#${cat.color.toString(16).padStart(6, "0")}` }} aria-hidden="true" />
                    <span>{cat.name}</span>
                </button>
            ))}
            <button
                type="button"
                className={cl("mute-chip")}
                onClick={() => {
                    setShown(false);
                    onDone?.();
                    openCategoryModal(null, channel.id);
                }}
            >
                + New
            </button>
        </div>}
    >
        {() => <Tooltip text="Pin DM" shouldShow={!open}>
            {tip => <button
                {...tip}
                ref={trigger}
                type="button"
                className={`${className}${open ? ` ${cl("action-on")}` : ""}`}
                aria-label="Pin DM"
                aria-expanded={open}
                onClick={e => {
                    stop(e);
                    setShown(!open);
                }}
            >
                <Glyph path={PIN_ICON} />
                {onDone && <><span>Pin DM…</span><Glyph path={NEXT_PATH} size={14} /></>}
            </button>}
        </Tooltip>}
    </Popout>;
}

function LaterPicker({ channel, message, saved, close }: {
    channel: Channel;
    message: Message;
    saved: boolean;
    close: () => void;
}) {
    const choose = (choiceId?: RemindChoiceId) => {
        const remindAt = choiceId ? computeRemindTime(choiceId) : undefined;
        const label = choiceId ? REMIND_CHOICES.find(one => one.id === choiceId)?.toast : "Saved for later in Catch Up";
        saveForLater(channel, message, remindAt, label);
        close();
    };

    return <div
        className={cl("mute-picker")}
        role="toolbar"
        aria-label="Save for later"
        onKeyDown={e => {
            if (e.key === "Escape") {
                stop(e);
                close();
            }
        }}
    >
        <span className={cl("mute-picker-label")}>{saved ? "Saved" : "Later"}</span>
        {saved ? (
            <button
                type="button"
                className={cl("mute-chip", "later-chip-remove")}
                onClick={() => {
                    removeFromLater(message.id);
                    close();
                }}
            >
                Remove
            </button>
        ) : (
            <button type="button" className={cl("mute-chip")} onClick={() => choose()}>Save</button>
        )}
        {REMIND_CHOICES.map(choice => (
            <button
                key={choice.id}
                type="button"
                className={cl("mute-chip")}
                onClick={() => choose(choice.id)}
            >
                {choice.label}
            </button>
        ))}
    </div>;
}

function Identity({ channel, subtitle, time }: { channel: Channel; subtitle?: string; time?: string; }) {
    const title = channelTitle(channel);
    const avatar = channelAvatar(channel);
    return <>
        {avatar
            ? <img className={cl("composer-avatar")} src={avatar} alt="" />
            : <span className={cl("composer-avatar")} aria-hidden="true">{Array.from(title)[0]}</span>}
        <span className={cl("identity-copy")}>
            <span className={cl("identity-line")}>
                <bdi className={cl("composer-title")}>{title}</bdi>
                {time && <time>{time}</time>}
            </span>
            {subtitle && <span className={cl("target")} dir="auto">{subtitle}</span>}
        </span>
    </>;
}

function Composer({ channel, last, close, setCloseGuard }: { channel: Channel; last?: Message; close: () => void; setCloseGuard(guarded: boolean): void; }) {
    const me = UserStore.getCurrentUser()?.id;
    const lastBlocked = Boolean(last && last.author.id !== me && RelationshipStore.isBlockedOrIgnored(last.author.id));
    const [replyTargetId, setReplyTargetId] = useState<string | null>(() => last && last.author.id !== me && !lastBlocked ? last.id : null);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [text, setText] = useState(() => DraftStore.getDraft(channel.id, DraftType.ChannelMessage) ?? "");
    const [rich, setRich] = useState(() => richOf(text));
    const [mentionReply, setMentionReply] = useState(() => defaultMention(last));
    const [silent, setSilent] = useState(false);
    const [keepOpen, setKeepOpen] = useState(false);
    const [showSnippets, setShowSnippets] = useState(false);
    const [files, setFiles] = useState<PendingAttachment[]>([]);
    const [sending, setSending] = useState(false);
    const [editorSeq, setEditorSeq] = useState(0);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const overlayCount = useRef(0);
    const filesRef = useRef<PendingAttachment[]>([]);
    filesRef.current = files;

    const snippets = parseSnippets();

    const syncGuard = (extra = false) => {
        setCloseGuard(keepOpen || extra || overlayCount.current > 0 || files.length > 0 || !!editingId || sending);
    };

    useEffect(() => {
        syncGuard();
        return () => setCloseGuard(false);
    }, [keepOpen, files.length, editingId, sending]);

    useEffect(() => () => {
        for (const item of filesRef.current) {
            if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        }
    }, []);

    const unread = useStateFromStores([ReadStateStore], () => ReadStateStore.hasUnread(channel.id), [channel.id]);
    const typingCount = useStateFromStores(
        [TypingStore],
        () => Object.keys(TypingStore.getTypingUsers(channel.id)).filter(id => id !== me).length,
        [channel.id]
    );
    const replyTarget = useStateFromStores(
        [MessageStore],
        () => {
            if (!replyTargetId) return null;
            const list = MessageStore.getMessages(channel.id)?._array ?? [];
            return list.find(m => m.id === replyTargetId) ?? (last?.id === replyTargetId ? last : null);
        },
        [channel.id, replyTargetId, last?.id]
    );
    const editingMessage = useStateFromStores(
        [MessageStore],
        () => {
            if (!editingId) return null;
            const list = MessageStore.getMessages(channel.id)?._array ?? [];
            return list.find(m => m.id === editingId) ?? null;
        },
        [channel.id, editingId]
    );

    const recipientId = !channel.isMultiUserDM() ? channel.recipients?.[0] : undefined;
    const title = channelTitle(channel);

    const addFiles = (incoming: FileList | File[]) => {
        const list = Array.from(incoming);
        if (!list.length) return;
        setFiles(prev => {
            const room = Math.max(0, MAX_PENDING_FILES - prev.length);
            const next = list.slice(0, room).map((file, idx) => ({
                id: `${Date.now()}-${idx}-${file.name}`,
                file,
                previewUrl: file.type.startsWith("image/") ? URL.createObjectURL(file) : null
            }));
            return [...prev, ...next];
        });
    };

    const removeFile = (id: string) => {
        setFiles(prev => {
            const found = prev.find(item => item.id === id);
            if (found?.previewUrl) URL.revokeObjectURL(found.previewUrl);
            return prev.filter(item => item.id !== id);
        });
    };

    const clearAllFiles = () => {
        setFiles(prev => {
            for (const item of prev) {
                if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
            }
            return [];
        });
    };

    const setDraftText = (next: string, remount = false) => {
        setText(next);
        setRich(richOf(next));
        if (remount) setEditorSeq(n => n + 1);
        if (!editingId) DraftActions.saveDraft(channel.id, next, DraftType.ChannelMessage);
    };

    const confirmDiscard = (done: () => void, includeFiles: boolean) => {
        if (sending || overlayCount.current) return;
        const hasFiles = includeFiles && files.length > 0;
        const hasEdits = editingId && text !== editingMessage?.content;
        if (!hasFiles && !hasEdits) return done();

        overlayCount.current++;
        syncGuard();
        Alerts.show({
            title: "Discard unfinished changes?",
            body: hasEdits && hasFiles ? "Your message edits and unsent attachments will be lost."
                : hasFiles ? "Unsent attachments will be removed. Your text draft will stay saved." : "Your edits to this message will be lost.",
            confirmText: "Discard",
            cancelText: "Keep working",
            onConfirm: done,
            onCloseCallback: () => {
                overlayCount.current--;
                syncGuard();
            }
        });
    };

    const cancelEdit = () => {
        setEditingId(null);
        const draft = DraftStore.getDraft(channel.id, DraftType.ChannelMessage) ?? "";
        setText(draft);
        setRich(richOf(draft));
        setEditorSeq(n => n + 1);
    };

    const startEditing = (message: Message) => {
        confirmDiscard(() => {
            if (editingId === message.id) return cancelEdit();
            setEditingId(message.id);
            setText(message.content ?? "");
            setRich(richOf(message.content ?? ""));
            setEditorSeq(n => n + 1);
        }, false);
    };

    const confirmDelete = (message: Message) => {
        overlayCount.current++;
        syncGuard(true);
        const done = () => {
            overlayCount.current = Math.max(0, overlayCount.current - 1);
            syncGuard();
        };
        Alerts.show({
            title: "Delete message?",
            body: "This cannot be undone.",
            confirmText: "Delete",
            cancelText: "Cancel",
            onConfirm: () => {
                if (!isSnowflake(channel.id) || !isSnowflake(message.id)) return;
                void Promise.resolve(MessageActions.deleteMessage(channel.id, message.id)).catch(() => {
                    showToast({ text: "Could not delete that message", variant: "critical" });
                });
                if (editingId === message.id) {
                    setEditingId(null);
                    setText("");
                    setRich(richOf(""));
                }
            },
            onCloseCallback: done
        });
    };

    const insertSnippet = (phrase: string) => {
        const trimmed = text.trimEnd();
        const next = trimmed ? `${trimmed} ${phrase}` : phrase;
        setDraftText(next, true);
        setShowSnippets(false);
    };

    const submit = async ({ value }: { value: string; }) => {
        if (sending || (editingId && !editingMessage)) return { shouldClear: false, shouldRefocus: true };
        const content = value.trim();

        if (editingMessage) {
            if (!content) return { shouldClear: false, shouldRefocus: true };
            setSending(true);
            try {
                await MessageActions.editMessage(channel.id, editingMessage.id, MessageParser.parse(channel, content));
                cancelEdit();
                return { shouldClear: !DraftStore.getDraft(channel.id, DraftType.ChannelMessage), shouldRefocus: true };
            } catch (err) {
                logger.error("could not edit", err);
                showToast({ text: "Could not edit that message", variant: "critical" });
                return { shouldClear: false, shouldRefocus: true };
            } finally {
                setSending(false);
            }
        }

        if (!content && !files.length) return { shouldClear: false, shouldRefocus: true };

        const finalContent = silent && content && !/^@silent(\s|$)/i.test(content) ? `@silent ${content}` : content;
        const uploads = files.map(item => new CloudUploader({ file: item.file, platform: CloudUploadPlatform.WEB }, channel.id));

        setSending(true);
        try {
            await sendMessage(
                channel.id,
                MessageParser.parse(channel, finalContent),
                true,
                {
                    ...(replyTarget ? {
                        messageReference: { channel_id: channel.id, message_id: replyTarget.id },
                        allowedMentions: { parse: ["users", "roles", "everyone"], replied_user: mentionReply }
                    } : {}),
                    ...(uploads.length ? { attachmentsToUpload: uploads } : {})
                }
            );
            DraftActions.clearDraft(channel.id, DraftType.ChannelMessage);
            clearAllFiles();
            setSilent(false);
            if (settings.store.markReadOnReply && unread) ReadStateUtils.ackChannel(channel);
            if (keepOpen) {
                setText("");
                setRich(richOf(""));
                setEditorSeq(n => n + 1);
                return { shouldClear: true, shouldRefocus: true };
            }
            close();
            return { shouldClear: true, shouldRefocus: false };
        } catch (err) {
            logger.error("could not send", err);
            showToast({ text: "Could not send that message", variant: "critical" });
            return { shouldClear: false, shouldRefocus: true };
        } finally {
            setSending(false);
        }
    };

    return <div
        className={cl("composer")}
        role="dialog"
        aria-label={`Quick reply to ${title}`}
        onKeyDown={e => {
            if (e.key === "Escape") {
                stop(e);
                if (editingId) confirmDiscard(cancelEdit, false);
                else confirmDiscard(close, true);
            }
        }}
        onDragOver={e => {
            if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
        }}
        onDrop={e => {
            if (e.dataTransfer?.files?.length) {
                stop(e);
                addFiles(e.dataTransfer.files);
            }
        }}
        onPaste={e => {
            const pasted = e.clipboardData?.files;
            if (pasted?.length) {
                stop(e);
                addFiles(pasted);
            }
        }}
    >
        <div className={cl("composer-header")}>
            {recipientId && isSnowflake(recipientId) ? (
                <Tooltip text="Open profile">
                    {tip => <button
                        {...tip}
                        type="button"
                        className={cl("composer-identity")}
                        aria-label={`Open profile of ${title}`}
                        onClick={e => {
                            stop(e);
                            void openUserProfile(recipientId, null);
                        }}
                    >
                        <Identity channel={channel} subtitle={typingCount ? "typing…" : "Quick reply"} />
                    </button>}
                </Tooltip>
            ) : (
                <div className={cl("composer-identity")}>
                    <Identity channel={channel} subtitle={typingCount ? "typing…" : "Quick reply"} />
                </div>
            )}
            <div className={cl("composer-header-actions")}>
                {settings.store.pinButton && <PinControl
                    channel={channel}
                    className={cl("composer-btn")}
                    onBusy={busy => {
                        overlayCount.current = Math.max(0, overlayCount.current + (busy ? 1 : -1));
                        syncGuard();
                    }}
                />}
                <Tooltip text={keepOpen ? "Keep open: On" : "Keep open after sending"}>
                    {tip => <button
                        {...tip}
                        type="button"
                        className={cl("composer-btn", { "composer-btn-on": keepOpen })}
                        aria-label="Keep quick reply open after sending"
                        aria-pressed={keepOpen}
                        onClick={e => {
                            stop(e);
                            setKeepOpen(prev => !prev);
                        }}
                    >
                        <Glyph path={KEEP_OPEN_ICON} />
                    </button>}
                </Tooltip>
                <MuteControl
                    channelId={channel.id}
                    className={cl("composer-btn")}
                    onToggle={open => {
                        overlayCount.current = Math.max(0, overlayCount.current + (open ? 1 : -1));
                        syncGuard();
                    }}
                />
                {unread && <Tooltip text="Mark as read">
                    {tip => <button
                        {...tip}
                        type="button"
                        className={cl("composer-btn")}
                        aria-label="Mark as read"
                        onClick={e => {
                            stop(e);
                            ReadStateUtils.ackChannel(channel);
                        }}
                    >
                        <Glyph path={READ_PATH} />
                    </button>}
                </Tooltip>}
                <Tooltip text="Open conversation">
                    {tip => <button
                        {...tip}
                        type="button"
                        className={cl("composer-btn")}
                        aria-label="Open conversation"
                        onClick={e => {
                            stop(e);
                            confirmDiscard(() => {
                                if (isSnowflake(channel.id)) NavigationRouter.transitionTo(`/channels/@me/${channel.id}`);
                                close();
                            }, true);
                        }}
                    >
                        <Glyph path={OPEN_ICON} />
                    </button>}
                </Tooltip>
                <Tooltip text="Close">
                    {tip => <button
                        {...tip}
                        type="button"
                        className={cl("composer-btn")}
                        aria-label="Close quick reply"
                        onClick={e => {
                            stop(e);
                            confirmDiscard(close, true);
                        }}
                    >
                        <Glyph path={CLOSE_PATH} size={15} />
                    </button>}
                </Tooltip>
            </div>
        </div>
        <Context
            channel={channel}
            replyTargetId={replyTargetId}
            editingId={editingId}
            onPickTarget={message => {
                if (editingId) return;
                setReplyTargetId(curr => {
                    const next = curr === message.id ? null : message.id;
                    if (next) setMentionReply(defaultMention(message));
                    return next;
                });
            }}
            onEditMessage={startEditing}
            onDeleteMessage={confirmDelete}
            onOverlayToggle={open => {
                overlayCount.current = Math.max(0, overlayCount.current + (open ? 1 : -1));
                syncGuard();
            }}
        />
        <div className={cl("write")}>
            {editingMessage ? (
                <div className={cl("reply-bar", "reply-bar-edit")}>
                    <Glyph path={EDIT_ICON} size={15} />
                    <span className={cl("reply-bar-label")}>Editing your message</span>
                    <button
                        type="button"
                        className={cl("reply-bar-clear")}
                        aria-label="Cancel edit"
                        onClick={() => startEditing(editingMessage)}
                    >
                        <Glyph path={CLOSE_PATH} size={15} />
                    </button>
                </div>
            ) : replyTarget && (
                <div className={cl("reply-bar")}>
                    <Glyph path={REPLY_PATH} size={15} />
                    <span className={cl("reply-bar-label")}>
                        Replying to <bdi className={cl("reply-bar-name")}>{nameOf(replyTarget)}</bdi>
                    </span>
                    <div className={cl("reply-bar-controls")}>
                        <Tooltip text={mentionReply ? "Ping author: On" : "Ping author: Off"}>
                            {tip => <button
                                {...tip}
                                type="button"
                                className={cl("mention-pill", { "mention-pill-on": mentionReply })}
                                aria-label={mentionReply ? "Mention on reply enabled" : "Mention on reply disabled"}
                                aria-pressed={mentionReply}
                                onClick={() => setMentionReply(prev => !prev)}
                            >
                                {mentionReply ? "@ On" : "@ Off"}
                            </button>}
                        </Tooltip>
                        <Tooltip text="Send without replying">
                            {tip => <button
                                {...tip}
                                type="button"
                                className={cl("reply-bar-clear")}
                                aria-label="Clear reply target"
                                onClick={() => setReplyTargetId(null)}
                            >
                                <Glyph path={CLOSE_PATH} size={15} />
                            </button>}
                        </Tooltip>
                    </div>
                </div>
            )}
            {files.length > 0 && <div className={cl("attachments")}>
                {files.map(item => (
                    <div key={item.id} className={cl("attachment-chip")}>
                        {item.previewUrl
                            ? <img className={cl("attachment-thumb")} src={item.previewUrl} alt="" />
                            : <Glyph path={ATTACH_ICON} size={14} />}
                        <span className={cl("attachment-name")}>{item.file.name}</span>
                        <button
                            type="button"
                            className={cl("attachment-remove")}
                            aria-label={`Remove ${item.file.name}`}
                            onClick={() => removeFile(item.id)}
                        >
                            <Glyph path={CLOSE_PATH} size={13} />
                        </button>
                    </div>
                ))}
            </div>}
            {showSnippets && snippets.length > 0 && <div className={cl("snippets")} role="toolbar" aria-label="Quick reply snippets">
                {snippets.map((phrase, idx) => (
                    <button
                        key={`${idx}-${phrase}`}
                        type="button"
                        className={cl("snippet-chip")}
                        onClick={() => insertSnippet(phrase)}
                    >
                        {phrase}
                    </button>
                ))}
            </div>}
            <div
                className={cl("input-wrap")}
                onKeyDownCapture={e => {
                    if (e.key === "ArrowUp" && !text.trim() && !editingId) {
                        const list = (MessageStore.getMessages(channel.id)?._array ?? []).slice(-CONTEXT_SIZE);
                        const mine = [...list].reverse().find(m => m.author.id === me && !getVoiceNote(m) && typeof m.content === "string" && m.content.trim());
                        if (mine) {
                            e.preventDefault();
                            startEditing(mine);
                        }
                        return;
                    }
                    if (e.key === "Enter" && !e.shiftKey && !text.trim() && files.length > 0 && !editingMessage) {
                        e.preventDefault();
                        e.stopPropagation();
                        void submit({ value: text });
                    }
                }}
            >
                <ChannelTextArea
                    key={`${channel.id}:${editingId ?? "compose"}:${editorSeq}`}
                    className={cl("reply")}
                    type={ChatInputTypes.USER_PROFILE_REPLY}
                    channel={channel}
                    placeholder={editingMessage ? "Edit message" : replyTarget ? `Reply to ${nameOf(replyTarget)}` : `Message ${title}`}
                    textValue={text}
                    richValue={rich}
                    focused
                    onChange={(_: unknown, nextText: string, nextRich: ReturnType<typeof richOf>) => {
                        if (nextText === text) return;
                        setText(nextText);
                        setRich(nextRich);
                        if (!editingId) DraftActions.saveDraft(channel.id, nextText, DraftType.ChannelMessage);
                    }}
                    onSubmit={submit}
                />
            </div>
            <div className={cl("composer-footer")}>
                <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    hidden
                    onChange={e => {
                        if (e.currentTarget.files?.length) addFiles(e.currentTarget.files);
                        e.currentTarget.value = "";
                    }}
                />
                {!editingMessage && <Tooltip text="Attach file">
                    {tip => <button
                        {...tip}
                        type="button"
                        className={cl("composer-tool")}
                        aria-label="Attach file"
                        disabled={files.length >= MAX_PENDING_FILES}
                        onClick={() => {
                            let settled = false;
                            const release = () => {
                                if (settled) return;
                                settled = true;
                                window.removeEventListener("focus", onFocus);
                                overlayCount.current = Math.max(0, overlayCount.current - 1);
                                syncGuard();
                            };
                            const onFocus = () => setTimeout(release, 250);
                            overlayCount.current++;
                            syncGuard(true);
                            window.addEventListener("focus", onFocus, { once: true });
                            fileInputRef.current?.click();
                        }}
                    >
                        <Glyph path={ATTACH_ICON} />
                    </button>}
                </Tooltip>}
                {!editingMessage && <Tooltip text={silent ? "Silent message: On" : "Send silently (@silent)"}>
                    {tip => <button
                        {...tip}
                        type="button"
                        className={cl("composer-tool", { "composer-tool-on": silent })}
                        aria-label="Toggle silent message"
                        aria-pressed={silent}
                        onClick={() => setSilent(prev => !prev)}
                    >
                        <Glyph path={SILENT_ICON} />
                        <span>Silent</span>
                    </button>}
                </Tooltip>}
                {snippets.length > 0 && <Tooltip text="Quick snippets">
                    {tip => <button
                        {...tip}
                        type="button"
                        className={cl("composer-tool", { "composer-tool-on": showSnippets })}
                        aria-label="Toggle quick snippets"
                        aria-expanded={showSnippets}
                        onClick={() => setShowSnippets(prev => !prev)}
                    >
                        <Glyph path={SNIPPET_ICON} />
                        <span>Snippets</span>
                    </button>}
                </Tooltip>}
                <button
                    type="button"
                    className={cl("composer-send")}
                    aria-busy={sending}
                    disabled={sending || (!text.trim() && (!files.length || Boolean(editingMessage)))}
                    onClick={() => void submit({ value: text })}
                >
                    <Glyph path={editingMessage ? READ_PATH : SEND_ICON} size={16} />
                    <span>{editingMessage ? "Save" : "Send"}</span>
                </button>
            </div>
        </div>
    </div>;
}

function emojiImage(emoji: Emoji): string | null {
    if ("id" in emoji && emoji.id) {
        if (!isSnowflake(emoji.id)) return null;
        return IconUtils.getEmojiURL({ id: emoji.id, animated: emoji.animated, size: 48 });
    }
    const raw = (emoji as Emoji & { url?: string; }).url;
    if (!raw) return null;
    if (raw.startsWith("/assets/")) return raw;
    return isTrustedDiscordMediaUrl(raw) ? raw : null;
}

function ReactPicker({ channel, message, close }: { channel: Channel; message: Message; close: () => void; }) {
    const colors = React.useContext(getHearthColors());
    const [full, setFull] = useState(false);
    const top = ((EmojiStore.emojiReactionFrecencyWithoutFetchingLatest as unknown as { frequently: Emoji[]; }).frequently ?? []).slice(0, QUICK_REACTIONS);

    if (full || !top.length) {
        return <ReactionEmojiPicker
            channel={channel}
            closePopout={close}
            onSelectEmoji={({ emoji, willClose }: { emoji: EmojiSelectPayload | null; willClose: boolean; }) => {
                toggleReaction(channel, message, emoji);
                if (willClose) close();
            }}
        />;
    }

    return <div
        style={colors}
        className={cl("quick-react")}
        role="toolbar"
        aria-label="Quick reactions"
        onKeyDown={e => {
            if (e.key === "Escape") {
                stop(e);
                close();
            }
        }}
    >
        {top.map(emoji => {
            const payload = emoji as EmojiSelectPayload;
            const active = hasReacted(message, payload);
            const src = emojiImage(emoji);
            const label = active ? `Remove :${emoji.name}: reaction` : `React with :${emoji.name}:`;

            return <Tooltip key={emojiValue(payload)} text={active ? `Remove :${emoji.name}:` : `:${emoji.name}:`}>
                {tip => <button
                    {...tip}
                    type="button"
                    className={cl("quick-emoji", { "quick-emoji-on": active })}
                    aria-label={label}
                    aria-pressed={active}
                    onClick={() => {
                        toggleReaction(channel, message, payload);
                        close();
                    }}
                >
                    {src ? <img src={src} alt="" /> : <span>{payload.optionallyDiverseSequence || emoji.name}</span>}
                </button>}
            </Tooltip>;
        })}
        <Tooltip text="More reactions">
            {tip => <button
                {...tip}
                type="button"
                className={cl("quick-emoji", "quick-emoji-more")}
                aria-label="More reactions"
                onClick={() => setFull(true)}
            >
                <Glyph path={MORE_ICON} />
            </button>}
        </Tooltip>
    </div>;
}

interface PopoutActionProps {
    label: string;
    icon: string;
    className?: string;
    onToggle(open: boolean): void;
    renderPopout(close: () => void, setGuard: (guarded: boolean) => void): React.ReactNode;
}

function PopoutAction({ label, icon, className, onToggle, renderPopout }: PopoutActionProps) {
    const trigger = useRef<HTMLButtonElement>(null);
    const shownRef = useRef(false);
    const guardRef = useRef(false);
    const onToggleRef = useRef(onToggle);
    onToggleRef.current = onToggle;

    const [shown, setShown] = useState(false);

    const toggle = (next: boolean) => {
        if (next === shownRef.current) return;
        shownRef.current = next;
        if (!next) guardRef.current = false;
        setShown(next);
        onToggleRef.current(next);
    };

    useEffect(() => () => {
        if (shownRef.current) {
            shownRef.current = false;
            onToggleRef.current(false);
        }
    }, []);

    return <Popout
        position="bottom"
        align="right"
        targetElementRef={trigger}
        shouldShow={shown}
        onRequestClose={() => {
            if (!guardRef.current) toggle(false);
        }}
        renderPopout={() => <div onClick={contain} onMouseDown={contain}>{renderPopout(() => toggle(false), guarded => { guardRef.current = guarded; })}</div>}
    >
        {() => <Tooltip text={label} shouldShow={!shown}>
            {tip => <button
                {...tip}
                ref={trigger}
                type="button"
                className={`${className ?? cl("action")}${shown ? ` ${cl("action-on")}` : ""}`}
                aria-label={label}
                aria-expanded={shown}
                onClick={e => {
                    stop(e);
                    toggle(!shown);
                }}
            >
                <Glyph path={icon} />
            </button>}
        </Tooltip>}
    </Popout>;
}

export const READ_ICON = "M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2Z";
const PLAY_ICON = "M8 5.14v13.72a1 1 0 0 0 1.53.85l10.97-6.86a1 1 0 0 0 0-1.7L9.53 4.29A1 1 0 0 0 8 5.14Z";
const PAUSE_ICON = "M6 5h4v14H6V5Zm8 0h4v14h-4V5Z";
export const MUTED_BELL_ICON = "M3.28 2.22 2.22 3.28l3.52 3.52A6.97 6.97 0 0 0 5 11v5l-2 2v1h13.73l3.99 3.99 1.06-1.06L3.28 2.22ZM12 22a2.5 2.5 0 0 0 2.45-2h-4.9A2.5 2.5 0 0 0 12 22Zm7-7.17-10.8-10.8A6.98 6.98 0 0 1 11 4.08V3a1 1 0 1 1 2 0v1.08A7 7 0 0 1 19 11v3.83Z";
const CLOSE_ICON = "M18.3 5.71a1 1 0 0 0-1.41 0L12 10.59 7.11 5.7A1 1 0 0 0 5.7 7.11L10.59 12 5.7 16.89a1 1 0 1 0 1.41 1.41L12 13.41l4.89 4.89a1 1 0 0 0 1.41-1.41L13.41 12l4.89-4.89a1 1 0 0 0 0-1.4Z";
const CLOSE_PATH = "M6 6l12 12M18 6 6 18";
const READ_PATH = "m4 12 5 5L20 6";
const MUTED_PATH = "M3 3l18 18M6 8v3q0 4-2 6h13M10 20q2 2 4 0M10 3.3A6 6 0 0 1 18 9v2l.2 1";
const NEXT_PATH = "m9 6 6 6-6 6";
const MORE_ICON = "M12 5v14M5 12h14";
const COPY_ICON = "M10 8h9q2 0 2 2v9q0 2-2 2h-9q-2 0-2-2v-9q0-2 2-2ZM4 16q-1 0-1-2V5q0-2 2-2h9q2 0 2 2";
const BELL_ICON = "M4 17q2-2 2-6V9a6 6 0 0 1 12 0v2q0 4 2 6ZM10 20q2 2 4 0";
const OPEN_ICON = "M14 4h6v6M20 4l-9 9M9 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-3";
const LATER_ICON = "M7 3h10q2 0 2 2v16l-7-4.5L5 21V5q0-2 2-2Z";
const TRANSLATE_ICON = "M3 6h11M8.5 3v3m3 0c-.6 5-4 9-9 11M5 9c1 3 3.4 5.3 6 6m1 6 5-12 5 12m-8-4h6";
const PIN_ICON = "m10 3 11 11-2 1-3-.4L12 18l-6-6 3.4-4L9 5ZM9 15l-6 6";
const KEEP_OPEN_ICON = "M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM3 9h18m-6 4h2v3";
const SILENT_ICON = "M20.8 13.7A9 9 0 1 1 10.3 3.2a8 8 0 0 0 10.5 10.5Z";
const SNIPPET_ICON = "M13 2 4 14h7l-1 8 10-12h-8Z";
const ATTACH_ICON = "m19.6 11.6-8.3 8.3a5.6 5.6 0 0 1-8-8l9.1-9.1a4 4 0 0 1 5.7 5.7l-9.2 9.2a2.3 2.3 0 0 1-3.2-3.3l8.4-8.3";
const SEND_ICON = "m3 4 18 8-18 8 2-8-2-8Zm2 8h16";
const EDIT_ICON = "m4 16-1 5 5-1L21 7l-4-4ZM14 6l4 4";
const DELETE_ICON = "M3 6h18M9 6V3h6v3m4 0-1 13q0 2-2 2H8q-2 0-2-2L5 6m5 4v7m4-7v7";

function Glyph({ path, size = 17 }: { path: string; size?: number; }) {
    return <svg className={cl("glyph")} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d={path} />
    </svg>;
}
const LATER_LIMIT = 50;

interface Later {
    channelId: string;
    guildId: string;
    messageId: string;
    name: string;
    text: string;
    at: number;
    remindAt?: number;
    reminded?: boolean;
}

function isSavedForLater(messageId: string): boolean {
    const list = (Settings.plugins.ChannelPeek?.later ?? []) as Later[];
    return list.some(one => one.messageId === messageId);
}

function removeFromLater(messageId: string) {
    const store = Settings.plugins.ChannelPeek;
    if (!store) return;
    const list = ((store.later ?? []) as Later[]).map(one => ({ ...one }));
    store.later = list.filter(one => one.messageId !== messageId);
    showToast({ text: "Removed from Catch Up" });
}

function saveForLater(channel: Channel, message: Message, remindAt?: number, toastText?: string) {
    const store = Settings.plugins.ChannelPeek;
    if (!store) return;

    const list = ((store.later ?? []) as Later[]).map(one => ({ ...one }));
    const existing = list.find(one => one.messageId === message.id);
    if (existing) {
        existing.remindAt = remindAt;
        existing.reminded = false;
        store.later = list;
    } else {
        store.later = [{
            channelId: channel.id,
            guildId: "",
            messageId: message.id,
            name: nameOf(message),
            text: plainText(message).slice(0, 200),
            at: SnowflakeUtils.extractTimestamp(message.id),
            ...(remindAt != null ? { remindAt, reminded: false } : {})
        }, ...list].slice(0, LATER_LIMIT);
    }

    showToast({ text: toastText ?? "Saved for later in Catch Up", variant: "success" });
}

function closeConversation(channel: Channel) {
    if (!isSnowflake(channel.id)) return;
    const wasSelected = SelectedChannelStore.getChannelId() === channel.id;
    const title = channelTitle(channel);
    if (channel.isMultiUserDM()) {
        Alerts.show({
            title: `Leave '${title}'?`,
            body: "You will not be able to rejoin this group unless someone adds you back.",
            confirmText: "Leave Group",
            cancelText: "Cancel",
            onConfirm: () => PrivateChannelActions.closePrivateChannel(channel.id, wasSelected)
        });
        return;
    }
    const recipientId = channel.recipients?.[0];
    const avatar = channelAvatar(channel);
    PrivateChannelActions.closePrivateChannel(channel.id, wasSelected);
    if (recipientId && isSnowflake(recipientId)) showCloseUndo({ recipientId, title, avatar, wasSelected });
}

type View = "more" | "reply" | "react" | "mute" | "later";

interface Panel {
    view: View;
    message?: Message;
    fromMenu: boolean;
}

interface MenuProps {
    channel: Channel;
    panel: Panel;
    muted: boolean;
    hidden: boolean;
    setGuard(guarded: boolean): void;
    navigate(view: View): void;
    close(): void;
}

function Item({ icon, label, onClick, danger, disabled, next }: {
    icon: string;
    label: string;
    onClick(): void;
    danger?: boolean;
    disabled?: boolean;
    next?: boolean;
}) {
    return <button type="button" className={cl("item", { "item-danger": danger })} onClick={onClick} disabled={disabled}>
        <Glyph path={icon} />
        <span>{label}</span>
        {next && <Glyph path={NEXT_PATH} size={14} />}
    </button>;
}

function VoiceItem({ id, url, durationSecs }: { id: string; url: string; durationSecs: number; }) {
    const state = useVoiceState(id);
    const total = state.duration || durationSecs;
    const label = state.loading ? "Loading voice message…" : state.playing
        ? `Pause voice (${formatDuration(state.currentTime)} / ${formatDuration(total)})`
        : `Play voice message${total ? ` (${formatDuration(total)})` : ""}`;

    return <Item icon={state.playing ? "M8 5v14m8-14v14" : "M6 4v16l13-8Z"} label={label} disabled={state.loading}
        onClick={() => void toggleVoiceNote(id, url, durationSecs)} />;
}

function moveFocus(e: React.KeyboardEvent, horizontal: boolean) {
    const list = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")].filter(b => b.offsetWidth);
    const index = list.indexOf(e.target as HTMLButtonElement);
    if (index < 0) return;
    let direction = 0;
    if (horizontal && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
        direction = (e.key === "ArrowRight") !== e.currentTarget.matches(":dir(rtl)") ? 1 : -1;
    } else if (!horizontal && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        direction = e.key === "ArrowDown" ? 1 : -1;
    } else if (!horizontal && e.key === "Tab") {
        direction = e.shiftKey ? -1 : 1;
    } else return;
    stop(e);
    list[(index + direction + list.length) % list.length].focus();
}

function HearthMenu({ channel, panel, muted, hidden, setGuard, navigate, close }: MenuProps) {
    const { view, message, fromMenu } = panel;
    const { quickReply, quickReact, copyButton, pinButton, markReadButton, laterButton, muteButton, translateButton, closeButton, blurPreviews } = settings.store;
    const unread = useStateFromStores([ReadStateStore], () => ReadStateStore.hasUnread(channel.id), [channel.id]);
    const translation = useTranslation(message?.id ?? "");
    const [translating, setTranslating] = useState(false);
    const menu = useRef<HTMLDivElement>(null);

    useLayoutEffect(() => {
        menu.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    }, [view]);

    const back = () => fromMenu ? navigate("more") : close();
    if (view === "reply" && !hidden) return <Composer channel={channel} last={message} close={close} setCloseGuard={setGuard} />;

    const voice = message && getVoiceNote(message);
    const text = message ? plainText(message).trim() : "";
    const saved = message && laterButton && isSavedForLater(message.id);
    const time = message && new Date(SnowflakeUtils.extractTimestamp(message.id)).toLocaleTimeString(undefined, { timeStyle: "short" });

    const onRead = async () => {
        if (unread) {
            ReadStateUtils.ackChannel(channel);
            showToast({ text: "Marked as read" });
        } else if (message) {
            try {
                await markUnread(channel.id, message.id);
            } catch {
                showToast({ text: "Could not mark as unread", variant: "critical" });
            }
        }
        close();
    };

    return <div
        ref={menu}
        className={cl("hearth-menu", { "hearth-picker": view !== "more" })}
        role="dialog"
        aria-label={`Actions for ${channelTitle(channel)}`}
        onKeyDownCapture={e => {
            if (e.key === "Escape") {
                stop(e);
                back();
            }
        }}
        onKeyDown={e => {
            if (view === "react" && (e.key === "ArrowLeft" || e.key === "ArrowRight")) moveFocus(e, true);
            else moveFocus(e, false);
        }}
    >
        <div className={cl("menu-title")}>
            <Identity channel={channel} time={time} subtitle={!blurPreviews && view !== "mute" ? text : undefined} />
        </div>
        {view === "react" && message && <ReactPicker channel={channel} message={message} close={close} />}
        {view === "later" && message && <LaterPicker channel={channel} message={message} saved={!!saved} close={close} />}
        {view === "mute" && <MutePicker channelId={channel.id} close={close} />}
        {view === "more" && <>
            {!hidden && quickReply && <Item next label="Quick reply" icon={REPLY_PATH} onClick={() => navigate("reply")} />}
            {message && quickReact && <Item next label="Add reaction" icon={REACT_PATH} onClick={() => navigate("react")} />}
            {message && voice && <VoiceItem id={message.id} url={voice.url} durationSecs={voice.durationSecs} />}
            {copyButton && !voice && !!text && <Item label="Copy message" icon={COPY_ICON} onClick={() => {
                void Promise.resolve(copyToClipboard(text)).then(() => showToast({ text: "Message copied" }))
                    .catch(() => showToast({ text: "Could not copy message", variant: "critical" }));
                close();
            }} />}
            {message && laterButton && isPluginEnabled("ChannelPeek") && <Item next label={saved ? "Saved in Catch Up" : "Save for later"}
                icon={saved ? READ_PATH : LATER_ICON} onClick={() => navigate("later")} />}
            {message?.content && translateButton && isPluginEnabled("Translate") && <Item
                label={translating ? "Translating…" : translation ? "Show original" : "Translate message"}
                disabled={translating}
                icon={TRANSLATE_ICON}
                onClick={() => {
                    if (translation) {
                        clearTranslation(message.id);
                        return;
                    }
                    setTranslating(true);
                    translate("received", message.content)
                        .then(result => setTranslation(message.id, result.text))
                        .catch(() => showToast({ text: "Could not translate that", variant: "critical" }))
                        .finally(() => setTranslating(false));
                }}
            />}
            <div className={cl("menu-section")}>
                {markReadButton && (unread || !!message) && <Item icon={unread ? READ_PATH : UNREAD_ICON} label={unread ? "Mark as read" : "Mark as unread"} onClick={onRead} />}
                {pinButton && <PinControl channel={channel} className={cl("item")} onDone={close} onBusy={setGuard} />}
                {muteButton && muted && <Item icon={MUTED_PATH} label="Unmute" onClick={() => {
                    setChannelMute(channel.id, 0, "Unmuted conversation");
                    close();
                }} />}
                {muteButton && <Item next icon={BELL_ICON} label={muted ? muteDescription(channel.id) : "Mute…"} onClick={() => navigate("mute")} />}
            </div>
            {closeButton && !channel.isSystemDM() && <Item icon={CLOSE_PATH} danger label={channel.isMultiUserDM() ? "Leave group" : "Close DM"} onClick={() => {
                close();
                closeConversation(channel);
            }} />}
        </>}
        <button type="button" className={cl("menu-dismiss")} aria-label={fromMenu ? "Back" : "Close menu"} onClick={back}>
            <Glyph path={fromMenu ? "m15 6-6 6 6 6" : CLOSE_PATH} size={16} />
        </button>
    </div>;
}

const UNREAD_ICON = "M3 7l9 6 5-4M13 5H5q-2 0-2 2v10q0 2 2 2h14q2 0 2-2v-6M21 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z";
const REPLY_PATH = "M10 6 3.5 12 10 18v-4c5.2 0 8.6.4 11 4-.3-7.4-4.1-9-11-9Z";
const REACT_PATH = "M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9ZM8.5 10v.7m7-.7v.7m-7 3.5q3.5 4 7 0";
const MORE_PATH = "M5 12v.01M12 12v.01M19 12v.01";
const UNMUTE_PATH = "M4 17q2-2 2-6V9a6 6 0 0 1 12 0v2q0 4 2 6ZM10 20q2 2 4 0M3 9q-.2-3 2-5m16 5q.2-3-2-5";

export function Actions({ channel, palette }: { channel: Channel; palette?: { darkBackground?: string; lightBackground?: string; }; }) {
    const { copyButton, muteButton, quickReply, quickReact, markReadButton, laterButton, translateButton, closeButton, pinButton, hideMuted, hideInStreamerMode } = settings.use([
        "copyButton", "muteButton", "quickReply", "quickReact", "markReadButton", "laterButton", "translateButton", "closeButton", "pinButton", "hideMuted", "hideInStreamerMode"
    ]);
    const latest = useLastMessage(channel.id);
    const [panel, setPanel] = useState<Panel | null>(null);
    const rail = useRef<HTMLDivElement>(null);
    const trigger = useRef<HTMLButtonElement | null>(null);
    const guarded = useRef(false);
    const ink = `vc-mp-ink-${React.useId().replace(/[^a-z0-9_-]/gi, "")}`;
    const muted = useStateFromStores([UserGuildSettingsStore], () => UserGuildSettingsStore.isChannelMuted(null!, channel.id), [channel.id]);
    const streamer = useStateFromStores([StreamerModeStore], () => StreamerModeStore.hidePersonalInformation);
    const message = panel ? panel.message : latest;
    const author = message?.author.id ?? latest?.author.id;
    const blocked = useStateFromStores([RelationshipStore], () => !!author && RelationshipStore.isBlockedOrIgnored(author), [author]);
    const hidden = (muted && hideMuted) || blocked;
    const canClose = closeButton && !channel.isSystemDM();
    const available = !(hideInStreamerMode && streamer) && (canClose || muteButton || markReadButton || (pinButton && isPluginEnabled("PinDMs"))
        || (!hidden && (quickReply || (message && (quickReact || copyButton || laterButton || translateButton || !!getVoiceNote(message))))));

    useEffect(() => {
        if (!available) return;
        const row = rail.current?.closest<HTMLElement>('[class*="interactive_"]');
        if (!row) return;
        const shortcut = (e: KeyboardEvent) => {
            if (!(e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))) return;
            e.preventDefault();
            e.stopPropagation();
            rail.current?.querySelector<HTMLButtonElement>('[data-action="more"]')?.click();
        };
        row.addEventListener("keydown", shortcut, true);
        return () => row.removeEventListener("keydown", shortcut, true);
    }, [available]);

    useEffect(() => {
        if (panel && (!available || (hidden && panel.message))) {
            guarded.current = false;
            setPanel(null);
        }
    }, [available, hidden, panel]);

    if (!available) return null;
    const style = {
        "--mp-tone": palette?.darkBackground || palette?.lightBackground || "#ffae77",
        "--mp-paint": `url(#${ink}) currentColor`
    } as React.CSSProperties;

    const close = () => {
        guarded.current = false;
        setPanel(null);
        trigger.current?.focus({ preventScroll: true });
    };
    const navigate = (view: View) => setPanel({ view, fromMenu: view !== "more", message: hidden ? undefined : message });

    const button = (action: "reply" | "react" | "more" | "unmute", label: string, path: string) => {
        const expanded = !!panel && (panel.fromMenu ? "more" : panel.view) === action;
        return <Tooltip text={label} shouldShow={!panel}>
            {tip => <button
                {...tip}
                type="button"
                className={cl("action")}
                data-action={action}
                tabIndex={action === "more" ? 0 : -1}
                aria-label={label}
                aria-expanded={action === "unmute" ? undefined : expanded}
                aria-haspopup={action === "unmute" ? undefined : "dialog"}
                onClick={e => {
                    stop(e);
                    if (guarded.current) return;
                    if (expanded) return close();
                    if (action === "unmute") {
                        setChannelMute(channel.id, 0, "Unmuted conversation");
                        return;
                    }
                    trigger.current = e.currentTarget;
                    setPanel({ view: action, fromMenu: false, message: hidden ? undefined : latest });
                }}
            >
                <svg width={17} height={17} viewBox="0 0 24 24" fill="none" stroke={`url(#${ink}) currentColor`} strokeWidth={action === "more" ? 4 : 2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d={path} />
                </svg>
            </button>}
        </Tooltip>;
    };
    const Colors = getHearthColors();
    return <Popout
        position="bottom"
        align="right"
        autoInvert
        nudgeAlignIntoViewport
        targetElementRef={rail}
        shouldShow={!!panel}
        onRequestClose={() => {
            if (!guarded.current) setPanel(null);
        }}
        renderPopout={() => panel && <div className={cl("popup")} style={style} onMouseDown={contain} onClick={contain} onKeyDown={contain}>
            <Colors.Provider value={style}>
                <HearthMenu
                    channel={channel}
                    panel={hidden ? { ...panel, message: undefined } : panel}
                    muted={muted}
                    hidden={hidden}
                    close={close}
                    navigate={navigate}
                    setGuard={value => { guarded.current = value; }}
                />
            </Colors.Provider>
        </div>}
    >
        {() => <div
            ref={rail}
            className={cl("actions", { "actions-open": panel, "actions-close": canClose })}
            role="toolbar"
            aria-label="Conversation actions"
            aria-keyshortcuts="Shift+F10"
            style={style}
            onMouseDown={stop}
            onClick={stop}
            onKeyDown={e => {
                if (e.key === "Escape" && !guarded.current) {
                    stop(e);
                    if (panel) close();
                    else e.currentTarget.closest('[class*="interactive_"]')?.querySelector<HTMLElement>("a")?.focus();
                } else moveFocus(e, true);
            }}
        >
            <svg width={0} height={0} aria-hidden="true" className={cl("ink")}>
                <defs>
                    <linearGradient id={ink} gradientUnits="userSpaceOnUse" x1="0" x2="24" y1="0" y2="24">
                        <stop offset="0" />
                        <stop offset=".48" />
                        <stop offset="1" />
                    </linearGradient>
                </defs>
            </svg>
            {muted && muteButton
                ? button("unmute", "Unmute conversation", UNMUTE_PATH)
                : !hidden && <>
                    {quickReply && button("reply", "Quick reply", REPLY_PATH)}
                    {quickReact && message && button("react", "Add reaction", REACT_PATH)}
                </>}
            {button("more", "More actions", MORE_PATH)}
        </div>}
    </Popout>;
}
