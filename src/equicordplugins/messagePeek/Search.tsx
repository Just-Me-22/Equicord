/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isPluginEnabled } from "@api/PluginManager";
import { SettingsStore } from "@api/Settings";
import { isPinned } from "@plugins/pinDms/data";
import { classNameFactory } from "@utils/css";
import { pluralize } from "@utils/misc";
import { Alerts, ChannelStore, DraftStore, DraftType, MessageStore, NavigationRouter, ReadStateStore, ReadStateUtils, RelationshipStore, SelectedChannelStore, Tooltip, useEffect, useRef, UserGuildSettingsStore, UserStore, useState, useStateFromStores } from "@webpack/common";

import { READ_ICON } from "./Actions";
import { hasMedia, isSnowflake, plainText } from "./content";
import { isLoadingAll, loadAll, onLoaded, onSessionReset } from "./hooks";
import { settings } from "./settings";

const cl = classNameFactory("vc-message-peek-");

type FilterChip = "all" | "unread" | "mentions" | "pinned" | "groups" | "media" | "drafts";

let query = "";
let activeChip: FilterChip = "all";
let stepIndex = -1;
const listeners = new Set<() => void>();

function notifyAll() {
    listeners.forEach(notify => notify());
}

function setQuery(next: string) {
    query = next;
    stepIndex = -1;
    notifyAll();
}

function setChip(next: FilterChip) {
    activeChip = next;
    stepIndex = -1;
    notifyAll();
}

function resetAllFilters() {
    query = "";
    activeChip = "all";
    stepIndex = -1;
    notifyAll();
}

function useSearchStore() {
    const [, bump] = useState(0);

    useEffect(() => {
        const notify = () => bump(n => n + 1);
        listeners.add(notify);
        return () => void listeners.delete(notify);
    }, []);

    return { query, activeChip, stepIndex };
}

interface ParsedSearch {
    text: string;
    from: string;
    unread: boolean;
    mentions: boolean;
    pinned: boolean;
    muted: boolean;
    group: boolean;
    media: boolean;
    draft: boolean;
    needsMessages: boolean;
    active: boolean;
}

function parseSearch(raw: string, chip: FilterChip): ParsedSearch {
    let unread = chip === "unread";
    let mentions = chip === "mentions";
    let pinned = chip === "pinned";
    let muted = false;
    let group = chip === "groups";
    let media = chip === "media";
    let draft = chip === "drafts";
    const words: string[] = [];
    const senders: string[] = [];

    for (const token of raw.trim().split(/\s+/).filter(Boolean)) {
        const lower = token.toLowerCase();
        if (lower === "is:unread") unread = true;
        else if (lower === "is:mention" || lower === "is:mentions") mentions = true;
        else if (lower === "is:pinned" || lower === "is:pin") pinned = true;
        else if (lower === "is:muted") muted = true;
        else if (lower === "is:group") group = true;
        else if (lower === "has:media") media = true;
        else if (lower === "has:draft") draft = true;
        else if (lower.startsWith("from:") && lower.length > 5) senders.push(lower.slice(5));
        else words.push(lower);
    }

    const text = words.join(" ");
    const from = senders.join(" ");
    const needsMessages = media || text.length >= MIN_QUERY;
    const active = unread || mentions || pinned || muted || group || media || draft || text.length > 0 || from.length > 0;
    return { text, from, unread, mentions, pinned, muted, group, media, draft, needsMessages, active };
}

function nameOf(id: string) {
    const user = UserStore.getUser(id);
    return [RelationshipStore.getNickname(id), user?.globalName, user?.username];
}

function hasChannelDraft(channelId: string) {
    return Boolean(DraftStore.getDraft(channelId, DraftType.ChannelMessage)?.trim());
}

function isDmPinned(channelId: string) {
    if (UserGuildSettingsStore.isMessagesFavorite(channelId)) return true;
    return isPluginEnabled("PinDMs") && isPinned(channelId);
}

function matches(channelId: string, parsed: ParsedSearch, selectedId: string | undefined) {
    const channel = ChannelStore.getChannel(channelId);
    if (!channel) return false;

    if (parsed.unread && !ReadStateStore.hasUnread(channelId) && channelId !== selectedId) return false;
    if (parsed.mentions && ReadStateStore.getMentionCount(channelId) <= 0) return false;
    if (parsed.pinned && !isDmPinned(channelId)) return false;
    if (parsed.muted && !UserGuildSettingsStore.isChannelMuted(null!, channelId)) return false;
    if (parsed.group && !channel.isMultiUserDM()) return false;
    if (parsed.draft && !hasChannelDraft(channelId)) return false;

    const message = MessageStore.getLastMessage(channelId);
    if (parsed.media && !hasMedia(message)) return false;

    const names = [channel.name, ...channel.recipients.flatMap(nameOf)];
    if (parsed.from) {
        const sender = message?.author?.id ? nameOf(message.author.id) : [];
        const allNames = [...names, ...sender];
        if (!allNames.some(name => name?.toLowerCase().includes(parsed.from))) return false;
    }

    if (!parsed.text) return true;

    if (names.some(name => name?.toLowerCase().includes(parsed.text))) return true;

    return Boolean(message && plainText(message).toLowerCase().includes(parsed.text));
}

export function useFilteredIds(ids: string[]) {
    const { searchBox } = settings.use(["searchBox"]);
    const { query: raw, activeChip: chip } = useSearchStore();
    const parsed = parseSearch(raw, chip);
    const key = useStateFromStores(
        [ReadStateStore, SelectedChannelStore, DraftStore, UserGuildSettingsStore],
        () => {
            if (!parsed.active) return null;
            const selectedId = SelectedChannelStore.getChannelId();
            return ids.filter(id => matches(id, parsed, selectedId)).join();
        },
        [ids, raw, chip]
    );

    if (!searchBox || key == null) return ids;
    return key ? key.split(",") : [];
}

const FILTER_ICON = "M4 5h16l-6 7.5V19l-4 2v-8.5L4 5Z";
const SEARCH_ICON = "M10.5 3a7.5 7.5 0 1 0 4.65 13.38l4.23 4.24a1 1 0 0 0 1.42-1.42l-4.24-4.23A7.5 7.5 0 0 0 10.5 3Zm0 2a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11Z";
const CLEAR_ICON = "M18.3 5.71a1 1 0 0 0-1.41 0L12 10.59 7.11 5.7A1 1 0 0 0 5.7 7.11L10.59 12 5.7 16.89a1 1 0 1 0 1.41 1.41L12 13.41l4.89 4.89a1 1 0 0 0 1.41-1.41L13.41 12l4.89-4.89a1 1 0 0 0 0-1.4Z";
const MIN_QUERY = 2;
const REFRESH_MS = 300;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;

function refreshSoon() {
    refreshTimer ??= setTimeout(() => {
        refreshTimer = undefined;
        notifyAll();
    }, REFRESH_MS);
}

function useMatchedIds(parsed: ParsedSearch, depsKey: string) {
    const matchedKey = useStateFromStores(
        [ReadStateStore, SelectedChannelStore, DraftStore, UserGuildSettingsStore],
        () => {
            if (!parsed.active) return "";
            const selectedId = SelectedChannelStore.getChannelId();
            return ChannelStore.getSortedPrivateChannels()
                .map(channel => channel.id)
                .filter(id => matches(id, parsed, selectedId))
                .join();
        },
        [depsKey]
    );
    return matchedKey ? matchedKey.split(",") : [];
}

function SearchRow() {
    const inputRef = useRef<HTMLInputElement>(null);
    const { filterChips } = settings.use(["filterChips"]);
    const { query: storeQuery, activeChip: chip, stepIndex: step } = useSearchStore();
    const [value, setValue] = useState(storeQuery);

    useEffect(() => {
        if (value !== storeQuery) setValue(storeQuery);
    }, [storeQuery]);

    useEffect(() => onSessionReset(clearSearch), []);
    useEffect(() => {
        SettingsStore.addChangeListener("plugins.PinDMs.userBasedCategoryList", notifyAll);
        return () => SettingsStore.removeChangeListener("plugins.PinDMs.userBasedCategoryList", notifyAll);
    }, []);

    const update = (next: string) => {
        setValue(next);
        setQuery(next);
    };

    const parsed = parseSearch(value, chip);

    useEffect(() => onLoaded(refreshSoon), []);
    useEffect(() => {
        if (parsed.needsMessages) loadAll(ChannelStore.getSortedPrivateChannels().map(channel => channel.id));
    }, [parsed.needsMessages]);

    const channels = ChannelStore.getSortedPrivateChannels();
    const dms = parsed.needsMessages && isLoadingAll() ? channels.filter(channel => channel.lastMessageId) : [];
    const checked = dms.filter(channel => MessageStore.getLastMessage(channel.id)).length;
    const progress = dms.length > 0 ? Math.min(1, checked / dms.length) : 0;

    const unreadKey = useStateFromStores(
        [ReadStateStore],
        () => ChannelStore.getSortedPrivateChannels().filter(channel => ReadStateStore.hasUnread(channel.id)).map(channel => channel.id).join(),
        []
    );
    const unreadIds = unreadKey ? unreadKey.split(",") : [];

    const matchedIds = useMatchedIds(parsed, `${value}::${chip}`);
    const noMatches = parsed.active && matchedIds.length === 0;
    const clampedStep = step >= 0 && matchedIds.length > 0 ? Math.min(step, matchedIds.length - 1) : -1;

    const statusText = !parsed.active
        ? ""
        : dms.length > 0
            ? `${checked}/${dms.length}`
            : clampedStep >= 0
                ? `${clampedStep + 1}/${matchedIds.length}`
                : String(matchedIds.length);

    return <li className={cl("search")}>
        <div className={cl("search-field", { "search-field-empty": noMatches })}>
            <Tooltip text="Filter by name, message, from:name, is:unread, is:mention, is:pinned, is:muted, is:group, has:media, or has:draft. Use Up/Down and Enter.">
                {tip => <span {...tip} className={cl("search-icon")}>
                    <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d={SEARCH_ICON} /></svg>
                </span>}
            </Tooltip>
            <input
                ref={inputRef}
                className={cl("search-input")}
                value={value}
                placeholder="Filter DMs…"
                aria-label="Filter conversations by name, message, from:name, is:unread, is:mention, is:pinned, is:muted, is:group, has:media, or has:draft"
                onChange={e => update(e.currentTarget.value)}
                onKeyDown={e => {
                    if (e.key === "Escape") {
                        if (value) update("");
                        else if (chip !== "all") setChip("all");
                    } else if (e.key === "ArrowDown" && parsed.active && matchedIds.length > 0) {
                        e.preventDefault();
                        stepIndex = clampedStep < 0 ? 0 : (clampedStep + 1) % matchedIds.length;
                        notifyAll();
                    } else if (e.key === "ArrowUp" && parsed.active && matchedIds.length > 0) {
                        e.preventDefault();
                        stepIndex = clampedStep <= 0 ? matchedIds.length - 1 : clampedStep - 1;
                        notifyAll();
                    } else if (e.key === "Enter" && parsed.active && matchedIds.length > 0) {
                        e.preventDefault();
                        const target = matchedIds[clampedStep >= 0 ? clampedStep : 0];
                        if (isSnowflake(target)) NavigationRouter.transitionTo(`/channels/@me/${target}`);
                    }
                }}
            />
            <span
                className={cl("search-count", { "search-count-zero": noMatches, "search-count-step": clampedStep >= 0 })}
                role="status"
                aria-live="polite"
                title={noMatches ? "No matching conversations" : clampedStep >= 0 ? "Press Enter to open selected match" : undefined}
            >
                {statusText}
            </span>
            {value.length > 0 && <Tooltip text="Clear text">
                {tip => <button
                    {...tip}
                    type="button"
                    className={cl("search-clear")}
                    aria-label="Clear filter text"
                    onClick={() => {
                        update("");
                        inputRef.current?.focus();
                    }}
                >
                    <svg width={12} height={12} viewBox="0 0 24 24"><path fill="currentColor" d={CLEAR_ICON} /></svg>
                </button>}
            </Tooltip>}
            {dms.length > 0 && <span
                className={cl("search-progress-bar")}
                style={{ transform: `scaleX(${progress})` }}
                aria-hidden="true"
            />}
        </div>
        {!filterChips && <Tooltip text={chip === "unread" ? "Show all conversations" : unreadIds.length ? `Only unread (${unreadIds.length})` : "Only unread conversations"}>
            {tooltipProps => <button
                {...tooltipProps}
                type="button"
                className={cl("search-btn", { "action-on": chip === "unread", "search-btn-wide": unreadIds.length > 0 })}
                aria-label="Only unread conversations"
                aria-pressed={chip === "unread"}
                onClick={() => {
                    tooltipProps.onClick();
                    setChip(chip === "unread" ? "all" : "unread");
                }}
            >
                <svg width={13} height={13} viewBox="0 0 24 24"><path fill="currentColor" d={FILTER_ICON} /></svg>
                {unreadIds.length > 0 && <span className={cl("search-badge")}>{unreadIds.length > 99 ? "99+" : unreadIds.length}</span>}
            </button>}
        </Tooltip>}
        {unreadIds.length > 0 && <Tooltip text={`Mark ${pluralize(unreadIds.length, "DM")} as read`}>
            {tooltipProps => <button
                {...tooltipProps}
                type="button"
                className={cl("search-btn")}
                aria-label="Mark all DMs as read"
                onClick={() => {
                    tooltipProps.onClick();
                    Alerts.show({
                        title: "Mark all DMs as read?",
                        body: `${pluralize(unreadIds.length, "conversation")} will lose the unread mark. This cannot be undone.`,
                        confirmText: "Mark as read",
                        cancelText: "Cancel",
                        onConfirm: () => {
                            for (const id of unreadIds) ReadStateUtils.ackChannel(ChannelStore.getChannel(id));
                        }
                    });
                }}
            >
                <svg width={14} height={14} viewBox="0 0 24 24"><path fill="currentColor" d={READ_ICON} /></svg>
            </button>}
        </Tooltip>}
    </li>;
}

const CHIPS: readonly { id: FilterChip; label: string; title?: string; }[] = [
    { id: "all", label: "All" },
    { id: "unread", label: "Unread" },
    { id: "mentions", label: "@", title: "Mentions" },
    { id: "pinned", label: "Pinned" },
    { id: "groups", label: "Groups" },
    { id: "media", label: "Media" },
    { id: "drafts", label: "Drafts" }
];

function FilterChipsRow() {
    const { query: raw, activeChip: chip } = useSearchStore();
    const parsed = parseSearch(raw, chip);

    useEffect(() => {
        if (chip === "media") loadAll(ChannelStore.getSortedPrivateChannels().map(channel => channel.id));
    }, [chip]);

    const counts = useStateFromStores(
        [ReadStateStore, DraftStore, UserGuildSettingsStore],
        () => {
            const list = ChannelStore.getSortedPrivateChannels();
            return {
                unread: list.filter(channel => ReadStateStore.hasUnread(channel.id)).length,
                mentions: list.filter(channel => ReadStateStore.getMentionCount(channel.id) > 0).length,
                drafts: list.filter(channel => hasChannelDraft(channel.id)).length
            };
        },
        [],
        (a, b) => a.unread === b.unread && a.mentions === b.mentions && a.drafts === b.drafts
    );

    const matchedIds = useMatchedIds(parsed, `${raw}::${chip}`);
    const noMatches = parsed.active && matchedIds.length === 0;

    return <li className={cl("chips-row")}>
        <div
            className={cl("chips")}
            role="toolbar"
            aria-label="Conversation filters"
            onWheel={e => {
                if (e.deltaY && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                    e.currentTarget.scrollLeft += e.deltaY;
                }
            }}
        >
            {CHIPS.map(item => {
                const active = chip === item.id;
                const badge = item.id === "unread" && counts.unread > 0
                    ? (counts.unread > 99 ? "99+" : String(counts.unread))
                    : item.id === "mentions" && counts.mentions > 0
                        ? (counts.mentions > 99 ? "99+" : String(counts.mentions))
                        : item.id === "drafts" && counts.drafts > 0
                            ? String(counts.drafts)
                            : null;

                return <button
                    key={item.id}
                    type="button"
                    className={cl("chip", { "chip-on": active })}
                    aria-label={item.title ?? item.label}
                    title={item.title}
                    aria-pressed={active}
                    onClick={() => setChip(active && item.id !== "all" ? "all" : item.id)}
                >
                    <span>{item.label}</span>
                    {badge && <span className={cl("chip-count")}>{badge}</span>}
                </button>;
            })}
            {noMatches && <button
                type="button"
                className={cl("chip", "chip-reset")}
                aria-label="No matches. Reset filters"
                onClick={resetAllFilters}
            >
                Reset
            </button>}
        </div>
    </li>;
}

export function withSearch(children: React.ReactNode[] | null | undefined) {
    if (!settings.store.searchBox) return children;
    const rows: React.ReactNode[] = [...(children ?? []), <SearchRow key="vc-message-peek-search" />];
    if (settings.store.filterChips) rows.push(<FilterChipsRow key="vc-message-peek-chips" />);
    return rows;
}

export function clearSearch() {
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
    resetAllFilters();
}
