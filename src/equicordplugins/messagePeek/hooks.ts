/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Message, ReactionEmoji } from "@vencord/discord-types";
import { findByPropsLazy } from "@webpack";
import { ChannelStore, FluxDispatcher, MessageStore, showToast, useEffect, UserStore, useState } from "@webpack/common";

import { clearContentCache, isTrustedDiscordMediaUrl, resolveLiveUrl, startKeywordHighlight, stopKeywordHighlight } from "./content";

const MessageActions = findByPropsLazy("fetchMessages", "sendMessage");

const watchers = new Map<string, Set<() => void>>();

const MESSAGE_EVENTS = ["MESSAGE_CREATE", "MESSAGE_UPDATE", "MESSAGE_DELETE", "MESSAGE_DELETE_BULK", "LOAD_MESSAGES_SUCCESS"] as const;
const REACTION_EVENTS = ["MESSAGE_REACTION_ADD", "MESSAGE_REACTION_REMOVE"] as const;
const SESSION_EVENTS = ["CONNECTION_OPEN", "LOGOUT"] as const;

interface ReactionEvent {
    type: typeof REACTION_EVENTS[number];
    channelId: string;
    messageId: string;
    userId: string;
    emoji?: ReactionEmoji;
}

export interface SeenReaction {
    userId: string | null;
    emoji: ReactionEmoji;
}

const REACTIONS_MAX = 300;
const TRANSLATIONS_MAX = 200;
const reactions = new Map<string, SeenReaction>();
const sessionResetListeners = new Set<() => void>();

export function onSessionReset(listener: () => void) {
    sessionResetListeners.add(listener);
    return () => void sessionResetListeners.delete(listener);
}

function setCapped<K, V>(map: Map<K, V>, key: K, value: V, max: number) {
    if (map.has(key)) map.delete(key);
    while (map.size >= max) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
    }
    map.set(key, value);
}

function onReaction(event: ReactionEvent) {
    if (!event.emoji?.name || !watchers.has(event.channelId)) return;

    if (event.type === "MESSAGE_REACTION_ADD") {
        if (event.userId !== UserStore.getCurrentUser()?.id) {
            setCapped(reactions, event.messageId, { userId: event.userId, emoji: event.emoji }, REACTIONS_MAX);
        }
    } else {
        const seen = reactions.get(event.messageId);
        if (seen?.userId === event.userId && seen.emoji.name === event.emoji.name) reactions.delete(event.messageId);
    }

    onMessageEvent(event);
}

export function reactionOn(message: Message): SeenReaction | null {
    const others = message.reactions?.find(reaction => reaction.count > (reaction.me ? 1 : 0));
    if (!others) return null;
    return reactions.get(message.id) ?? { userId: null, emoji: others.emoji };
}

const PARALLEL = 3;
const RETRIES = 3;
const RETRY_MS = 15_000;
const asked = new Set<string>();
const waiting: string[] = [];
const tries = new Map<string, number>();
const retryTimers = new Set<ReturnType<typeof setTimeout>>();
const wanted = new Set<string>();
const loadListeners = new Set<() => void>();
let running = 0;

export function loadAll(channelIds: string[]) {
    for (const channelId of channelIds) {
        if (asked.has(channelId) || MessageStore.getLastMessage(channelId) || !ChannelStore.getChannel(channelId)?.lastMessageId) continue;
        asked.add(channelId);
        wanted.add(channelId);
        waiting.push(channelId);
    }
    pump();
}

export function isLoadingAll() {
    return wanted.size > 0;
}

export function onLoaded(listener: () => void) {
    loadListeners.add(listener);
    return () => void loadListeners.delete(listener);
}

const translations = new Map<string, string>();
const translationListeners = new Set<() => void>();

export function setTranslation(messageId: string, text: string) {
    setCapped(translations, messageId, text, TRANSLATIONS_MAX);
    translationListeners.forEach(notify => notify());
}

export function clearTranslation(messageId: string) {
    if (!translations.delete(messageId)) return;
    translationListeners.forEach(notify => notify());
}

export function useTranslation(messageId: string) {
    const [, bump] = useState(0);

    useEffect(() => {
        const notify = () => bump(n => n + 1);
        translationListeners.add(notify);
        return () => void translationListeners.delete(notify);
    }, []);

    return translations.get(messageId);
}

export interface VoicePlaybackState {
    active: boolean;
    playing: boolean;
    loading: boolean;
    currentTime: number;
    duration: number;
    progress: number;
}

const IDLE_VOICE: VoicePlaybackState = {
    active: false,
    playing: false,
    loading: false,
    currentTime: 0,
    duration: 0,
    progress: 0
};

let voiceAudio: HTMLAudioElement | null = null;
let voiceMessageId: string | null = null;
let voiceLoading = false;
let voiceFallbackDuration = 0;
let voiceToken = 0;
const voiceListeners = new Set<() => void>();

function notifyVoice() {
    voiceListeners.forEach(notify => notify());
}

export function stopVoiceNote() {
    voiceToken++;
    voiceLoading = false;
    voiceMessageId = null;
    voiceFallbackDuration = 0;
    if (voiceAudio) {
        voiceAudio.pause();
        voiceAudio.removeAttribute("src");
        voiceAudio.load();
        voiceAudio = null;
    }
    notifyVoice();
}

export async function toggleVoiceNote(messageId: string, rawUrl: string, fallbackDuration = 0) {
    if (voiceMessageId === messageId && voiceAudio) {
        if (voiceLoading) return;
        if (!voiceAudio.paused) {
            voiceAudio.pause();
        } else {
            await voiceAudio.play().catch(() => {
                showToast({ text: "Could not play voice message", variant: "critical" });
            });
        }
        notifyVoice();
        return;
    }

    stopVoiceNote();
    const token = ++voiceToken;
    voiceMessageId = messageId;
    voiceLoading = true;
    voiceFallbackDuration = fallbackDuration;
    notifyVoice();

    const liveUrl = await resolveLiveUrl(rawUrl);
    if (token !== voiceToken) return;

    if (!liveUrl || !isTrustedDiscordMediaUrl(liveUrl)) {
        stopVoiceNote();
        showToast({ text: "Could not load voice message", variant: "critical" });
        return;
    }

    const audio = new Audio(liveUrl);
    audio.preload = "auto";
    voiceAudio = audio;

    const sync = () => {
        if (voiceAudio !== audio) return;
        notifyVoice();
    };

    audio.addEventListener("loadedmetadata", sync);
    audio.addEventListener("timeupdate", sync);
    audio.addEventListener("play", sync);
    audio.addEventListener("pause", sync);
    audio.addEventListener("ended", () => {
        if (voiceAudio !== audio) return;
        audio.currentTime = 0;
        notifyVoice();
    });
    audio.addEventListener("error", () => {
        if (voiceAudio !== audio) return;
        stopVoiceNote();
        showToast({ text: "Could not play voice message", variant: "critical" });
    });

    voiceLoading = false;
    try {
        await audio.play();
    } catch {
        if (token === voiceToken) {
            stopVoiceNote();
            showToast({ text: "Could not play voice message", variant: "critical" });
        }
        return;
    }
    if (token === voiceToken) notifyVoice();
}

function readVoiceState(messageId: string): VoicePlaybackState {
    if (!messageId || voiceMessageId !== messageId) return IDLE_VOICE;
    const currentTime = voiceAudio ? voiceAudio.currentTime : 0;
    const rawDuration = voiceAudio && Number.isFinite(voiceAudio.duration) && voiceAudio.duration > 0
        ? voiceAudio.duration
        : voiceFallbackDuration;
    const progress = rawDuration > 0 ? Math.min(1, Math.max(0, currentTime / rawDuration)) : 0;
    return {
        active: true,
        playing: Boolean(voiceAudio && !voiceAudio.paused && !voiceAudio.ended),
        loading: voiceLoading,
        currentTime,
        duration: rawDuration,
        progress
    };
}

export function useVoiceState(messageId: string): VoicePlaybackState {
    const [, bump] = useState(0);

    useEffect(() => {
        if (!messageId) return;
        const notify = () => bump(n => n + 1);
        voiceListeners.add(notify);
        return () => void voiceListeners.delete(notify);
    }, [messageId]);

    return readVoiceState(messageId);
}

function pump() {
    while (running < PARALLEL && waiting.length) {
        const channelId = waiting.shift()!;
        if (!watchers.has(channelId) && !wanted.has(channelId)) {
            asked.delete(channelId);
            continue;
        }

        running++;
        void loadRecent(channelId, 1).then(() => {
            running--;
            pump();
            if (wanted.delete(channelId)) loadListeners.forEach(notify => notify());

            if (MessageStore.getLastMessage(channelId) || !ChannelStore.getChannel(channelId)?.lastMessageId) return;
            const attempt = (tries.get(channelId) ?? 0) + 1;
            tries.set(channelId, attempt);
            if (attempt > RETRIES) return;

            const retry = setTimeout(() => {
                retryTimers.delete(retry);
                asked.delete(channelId);
                if (watchers.has(channelId)) fetchLast(channelId);
            }, RETRY_MS * attempt);
            retryTimers.add(retry);
        });
    }
}

export function loadRecent(channelId: string, limit: number): Promise<boolean> {
    return Promise.resolve(MessageActions.fetchMessages({ channelId, limit }))
        .then(() => true)
        .catch(() => false);
}

function fetchLast(channelId: string) {
    if (asked.has(channelId) || MessageStore.getLastMessage(channelId)) return;

    asked.add(channelId);
    waiting.push(channelId);
    pump();
}

function onMessageEvent(event: any) {
    const channelId = event.channelId ?? event.message?.channel_id;
    if (channelId == null) return;

    const listeners = watchers.get(channelId);
    if (listeners) for (const notify of listeners) notify();
}

function resetSessionState() {
    stopVoiceNote();
    clearContentCache();
    reactions.clear();
    waiting.length = 0;
    asked.clear();
    tries.clear();
    for (const retry of retryTimers) clearTimeout(retry);
    retryTimers.clear();
    wanted.clear();
    translations.clear();
    translationListeners.forEach(notify => notify());
    sessionResetListeners.forEach(notify => notify());
    for (const listeners of watchers.values()) {
        for (const notify of listeners) notify();
    }
}

export function useLastMessage(channelId: string) {
    const [message, setMessage] = useState(() => MessageStore.getLastMessage(channelId) as Message | undefined);

    useEffect(() => {
        const update = () => setMessage(MessageStore.getLastMessage(channelId) as Message | undefined);
        update();

        let listeners = watchers.get(channelId);
        if (!listeners) watchers.set(channelId, listeners = new Set());
        listeners.add(update);
        fetchLast(channelId);

        return () => {
            listeners!.delete(update);
            if (listeners!.size === 0) watchers.delete(channelId);
        };
    }, [channelId]);

    return message;
}

const tickers = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

export function useMinute(active: boolean) {
    const [, bump] = useState(0);

    useEffect(() => {
        if (!active) return;

        const notify = () => bump(n => n + 1);
        tickers.add(notify);
        timer ??= setInterval(() => tickers.forEach(tick => tick()), 60_000);

        return () => {
            tickers.delete(notify);
            if (tickers.size || !timer) return;
            clearInterval(timer);
            timer = undefined;
        };
    }, [active]);
}

export function startWatching() {
    startKeywordHighlight();
    for (const event of MESSAGE_EVENTS) FluxDispatcher.subscribe(event, onMessageEvent);
    for (const event of REACTION_EVENTS) FluxDispatcher.subscribe(event, onReaction);
    for (const event of SESSION_EVENTS) FluxDispatcher.subscribe(event, resetSessionState);
}

export function stopWatching() {
    stopVoiceNote();
    stopKeywordHighlight();
    clearContentCache();
    for (const event of MESSAGE_EVENTS) FluxDispatcher.unsubscribe(event, onMessageEvent);
    for (const event of REACTION_EVENTS) FluxDispatcher.unsubscribe(event, onReaction);
    for (const event of SESSION_EVENTS) FluxDispatcher.unsubscribe(event, resetSessionState);
    watchers.clear();
    reactions.clear();
    waiting.length = 0;
    asked.clear();
    tries.clear();
    for (const retry of retryTimers) clearTimeout(retry);
    retryTimers.clear();
    wanted.clear();
    loadListeners.clear();
    translations.clear();
    translationListeners.clear();
    voiceListeners.clear();
    sessionResetListeners.clear();
    tickers.clear();
    clearInterval(timer);
    timer = undefined;
}
