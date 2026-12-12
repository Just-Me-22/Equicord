/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { classNameFactory } from "@utils/css";
import { pluralize } from "@utils/misc";
import { Alerts, ChannelStore, MessageStore, ReadStateStore, ReadStateUtils, RelationshipStore, SelectedChannelStore, Tooltip, useEffect, UserStore, useState, useStateFromStores } from "@webpack/common";

import { READ_ICON } from "./Actions";
import { plainText } from "./content";
import { isLoadingAll, loadAll, onLoaded } from "./hooks";
import { settings } from "./settings";

const cl = classNameFactory("vc-message-peek-");

let query = "";
const listeners = new Set<() => void>();

function setQuery(next: string) {
    query = next;
    listeners.forEach(notify => notify());
}

function useQuery() {
    const [, bump] = useState(0);

    useEffect(() => {
        const notify = () => bump(n => n + 1);
        listeners.add(notify);
        return () => void listeners.delete(notify);
    }, []);

    return query;
}

function nameOf(id: string) {
    const user = UserStore.getUser(id);
    return [RelationshipStore.getNickname(id), user?.globalName, user?.username];
}

function matches(channelId: string, needle: string) {
    const channel = ChannelStore.getChannel(channelId);
    if (!channel) return false;

    const names = [channel.name, ...channel.recipients.flatMap(nameOf)];
    if (names.some(name => name?.toLowerCase().includes(needle))) return true;

    const message = MessageStore.getLastMessage(channelId);
    return Boolean(message && plainText(message).toLowerCase().includes(needle));
}

let unreadOnly = false;

export function useFilteredIds(ids: string[]) {
    const { searchBox } = settings.use(["searchBox"]);
    const needle = useQuery().trim().toLowerCase();
    const kept = useStateFromStores(
        [ReadStateStore, SelectedChannelStore],
        () => unreadOnly ? ids.filter(id => ReadStateStore.hasUnread(id) || id === SelectedChannelStore.getChannelId()).join() : null,
        [ids, unreadOnly]
    );

    if (!searchBox) return ids;

    const shown = kept == null ? ids : kept ? kept.split(",") : [];
    return needle ? shown.filter(id => matches(id, needle)) : shown;
}

const FILTER_ICON = "M4 5h16l-6 7.5V19l-4 2v-8.5L4 5Z";
const MIN_QUERY = 2;
const REFRESH_MS = 300;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;

function refreshSoon() {
    refreshTimer ??= setTimeout(() => {
        refreshTimer = undefined;
        listeners.forEach(notify => notify());
    }, REFRESH_MS);
}

function SearchRow() {
    const [value, setValue] = useState(query);
    useQuery();

    const update = (next: string) => {
        setValue(next);
        setQuery(next);
    };

    const searching = value.trim().length >= MIN_QUERY;

    useEffect(() => onLoaded(refreshSoon), []);
    useEffect(() => {
        if (searching) loadAll(ChannelStore.getSortedPrivateChannels().map(channel => channel.id));
    }, [searching]);

    const dms = searching && isLoadingAll() ? ChannelStore.getSortedPrivateChannels().filter(channel => channel.lastMessageId) : [];
    const checked = dms.filter(channel => MessageStore.getLastMessage(channel.id)).length;

    const unread = useStateFromStores(
        [ReadStateStore],
        () => ChannelStore.getSortedPrivateChannels().filter(channel => ReadStateStore.hasUnread(channel.id)).map(channel => channel.id).join(),
        []
    );

    return <li className={cl("search")}>
        <input
            className={cl("search-input")}
            value={value}
            placeholder="Filter by name or last message"
            aria-label="Filter conversations by name or last message"
            onChange={e => update(e.currentTarget.value)}
            onKeyDown={e => {
                if (e.key === "Escape") update("");
            }}
        />
        {dms.length > 0 && <Tooltip text={`Checked the last message of ${checked} of ${dms.length} conversations`}>
            {tooltipProps => <span {...tooltipProps} className={cl("search-progress")}>{checked}/{dms.length}</span>}
        </Tooltip>}
        <Tooltip text={unreadOnly ? "Show all conversations" : "Only unread conversations"}>
            {tooltipProps => <button
                {...tooltipProps}
                className={cl("action", { "action-on": unreadOnly })}
                aria-label="Only unread conversations"
                aria-pressed={unreadOnly}
                onClick={() => {
                    tooltipProps.onClick();
                    unreadOnly = !unreadOnly;
                    listeners.forEach(notify => notify());
                }}
            >
                <svg width={14} height={14} viewBox="0 0 24 24"><path fill="currentColor" d={FILTER_ICON} /></svg>
            </button>}
        </Tooltip>
        {unread && <Tooltip text="Mark all DMs as read">
            {tooltipProps => <button
                {...tooltipProps}
                className={cl("action")}
                aria-label="Mark all DMs as read"
                onClick={() => {
                    tooltipProps.onClick();
                    const ids = unread.split(",");
                    Alerts.show({
                        title: "Mark all DMs as read?",
                        body: `${pluralize(ids.length, "conversation")} will lose the unread mark. This cannot be undone.`,
                        confirmText: "Mark as read",
                        cancelText: "Cancel",
                        onConfirm: () => {
                            for (const id of ids) ReadStateUtils.ackChannel(ChannelStore.getChannel(id));
                        }
                    });
                }}
            >
                <svg width={14} height={14} viewBox="0 0 24 24"><path fill="currentColor" d={READ_ICON} /></svg>
            </button>}
        </Tooltip>}
    </li>;
}

export function withSearch(children: React.ReactNode[] | null | undefined) {
    if (!settings.store.searchBox) return children;
    return [...(children ?? []), <SearchRow key="vc-message-peek-search" />];
}

export function clearSearch() {
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
    unreadOnly = false;
    setQuery("");
}
