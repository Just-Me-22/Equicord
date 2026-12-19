/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { AttachmentIcon, GifIcon, ImageIcon, Microphone, StickerIcon, VideoIcon } from "@components/Icons";
import { classNameFactory } from "@utils/css";
import { Message, MessageAttachment } from "@vencord/discord-types";
import { MessageFlags, MessageType } from "@vencord/discord-types/enums";
import { Constants, Parser, RelationshipStore, RestAPI, Tooltip, useEffect, UserStore, useState } from "@webpack/common";

import { settings } from "./settings";

const cl = classNameFactory("vc-message-peek-");

export type AttachmentType = "image" | "gif" | "video" | "file";
type IconType = AttachmentType | "voice" | "sticker";

export const Icons: Record<IconType, React.ComponentType<{ size: string; className: string; }>> = {
    image: ImageIcon,
    file: AttachmentIcon,
    voice: Microphone,
    sticker: StickerIcon,
    gif: GifIcon,
    video: VideoIcon,
};

const ATTACHMENT_LABELS: Record<AttachmentType, string> = {
    gif: "GIF",
    image: "image",
    video: "video",
    file: "file"
};

export interface MessageContent {
    text: React.ReactNode;
    media?: React.ReactNode;
    icon?: IconType;
    action?: boolean;
    verb?: boolean;
    missed?: boolean;
}

export interface VoiceNoteInfo {
    url: string;
    durationSecs: number;
}

const HOUR = 60 * 60 * 1000;
const GIF_ONLY = /^https?:\/\/(\S+\.gif|(tenor|giphy|klipy)\.com\/\S*)$/i;
const LINK_ONLY = /^https?:\/\/([^\s/?#]+)\S*$/i;
const SPOILER = /\|\|[\s\S]+?\|\|/g;
const SNOWFLAKE_RE = /^\d{15,22}$/;
const STICKER_EXT: Partial<Record<number, string>> = { 1: "png", 2: "png", 4: "gif" };

const TRUSTED_MEDIA_HOSTS = new Set([
    "cdn.discordapp.com",
    "media.discordapp.net",
    "images-ext-1.discordapp.net",
    "images-ext-2.discordapp.net"
]);

function envHost(raw: string | undefined): string | null {
    if (!raw) return null;
    try {
        const normalized = raw.startsWith("//") ? `https:${raw}` : raw.startsWith("http") ? raw : `https://${raw}`;
        return new URL(normalized).hostname.toLowerCase();
    } catch {
        return null;
    }
}

export function isSnowflake(id: string | null | undefined): id is string {
    return typeof id === "string" && SNOWFLAKE_RE.test(id);
}

export function isTrustedDiscordMediaUrl(raw: string | null | undefined): raw is string {
    if (!raw) return false;
    try {
        const parsed = new URL(raw);
        if (parsed.protocol !== "https:") return false;
        const host = parsed.hostname.toLowerCase();
        if (TRUSTED_MEDIA_HOSTS.has(host)) return true;
        const proxyHost = envHost(window.GLOBAL_ENV?.MEDIA_PROXY_ENDPOINT);
        const cdnHost = envHost(window.GLOBAL_ENV?.CDN_HOST);
        return (proxyHost !== null && host === proxyHost) || (cdnHost !== null && host === cdnHost);
    } catch {
        return false;
    }
}

export function isAttachmentSpoiler(attachment: MessageAttachment): boolean {
    return Boolean(attachment.spoiler || attachment.filename?.startsWith("SPOILER_"));
}

function safeAttachmentLabel(attachment: MessageAttachment): string {
    return isAttachmentSpoiler(attachment) ? "Spoiler attachment" : attachment.filename;
}

const hideSpoilers = (text: string) => text.replace(SPOILER, "▮▮▮");

export function formatDuration(seconds: number) {
    const whole = Math.max(0, Math.round(seconds));
    return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

export function displayName(userId: string) {
    const user = UserStore.getUser(userId);
    return RelationshipStore.getNickname(userId) || user?.globalName || user?.username || "Someone";
}

export function getAttachmentType(contentType = ""): AttachmentType {
    if (contentType === "image/gif") return "gif";
    if (contentType.startsWith("image/")) return "image";
    if (contentType.startsWith("video/")) return "video";
    return "file";
}

export function getVoiceNote(message: Message | undefined): VoiceNoteInfo | null {
    if (!message || !(message.flags & MessageFlags.IS_VOICE_MESSAGE)) return null;
    const attachment = message.attachments?.[0] as (MessageAttachment & { duration_secs?: number; }) | undefined;
    if (!attachment) return null;
    const candidate = isTrustedDiscordMediaUrl(attachment.proxy_url)
        ? attachment.proxy_url
        : isTrustedDiscordMediaUrl(attachment.url)
            ? attachment.url
            : null;
    if (!candidate) return null;
    return {
        url: candidate,
        durationSecs: Number.isFinite(attachment.duration_secs) ? Number(attachment.duration_secs) : 0
    };
}

const FRESH_URL_MAX = 400;
const ASKED_URL_MAX = 600;
const freshUrls = new Map<string, string>();
const askedUrls = new Set<string>();
const urlWaiters = new Map<string, Set<(url: string) => void>>();
const queuedUrls: string[] = [];

function capMap<K, V>(map: Map<K, V>, max: number) {
    while (map.size >= max) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
    }
}

function capSet<T>(set: Set<T>, max: number) {
    while (set.size >= max) {
        const oldest = set.values().next().value;
        if (oldest === undefined) break;
        set.delete(oldest);
    }
}

function isExpired(url: string) {
    try {
        const ex = parseInt(new URL(url).searchParams.get("ex") ?? "", 16);
        return Number.isFinite(ex) && ex * 1000 < Date.now();
    } catch {
        return false;
    }
}

function refreshQueued() {
    const urls = queuedUrls.splice(0, 50);
    if (queuedUrls.length) setTimeout(refreshQueued);

    RestAPI.post({ url: Constants.Endpoints.ATTACHMENTS_REFRESH_URLS, body: { attachment_urls: urls } })
        .then(({ body }: { body: { refreshed_urls: { original: string; refreshed: string; }[]; }; }) => {
            for (const { original, refreshed } of body.refreshed_urls ?? []) {
                if (!isTrustedDiscordMediaUrl(refreshed)) continue;
                capMap(freshUrls, FRESH_URL_MAX);
                freshUrls.set(original, refreshed);
                urlWaiters.get(original)?.forEach(notify => notify(refreshed));
            }
        })
        .catch(() => { });
}

export function resolveLiveUrl(url: string): Promise<string | null> {
    if (!isTrustedDiscordMediaUrl(url)) return Promise.resolve(null);
    if (!isExpired(url)) return Promise.resolve(url);
    const cached = freshUrls.get(url);
    if (cached) return Promise.resolve(cached);

    return new Promise(resolve => {
        let settled = false;
        const done = (next: string | null) => {
            if (settled) return;
            settled = true;
            resolve(next);
        };

        let listeners = urlWaiters.get(url);
        if (!listeners) urlWaiters.set(url, listeners = new Set());
        const onUrl = (next: string) => {
            listeners?.delete(onUrl);
            if (!listeners?.size) urlWaiters.delete(url);
            done(next);
        };
        listeners.add(onUrl);

        if (!askedUrls.has(url)) {
            capSet(askedUrls, ASKED_URL_MAX);
            askedUrls.add(url);
            if (queuedUrls.push(url) === 1) setTimeout(refreshQueued);
        }

        setTimeout(() => {
            listeners?.delete(onUrl);
            if (!listeners?.size) urlWaiters.delete(url);
            done(freshUrls.get(url) ?? null);
        }, 6000);
    });
}

export function useLiveUrl(url: string) {
    const trusted = isTrustedDiscordMediaUrl(url);
    const [live, setLive] = useState(() => !trusted ? undefined : isExpired(url) ? freshUrls.get(url) : url);

    useEffect(() => {
        if (!trusted || live) return;

        let listeners = urlWaiters.get(url);
        if (!listeners) urlWaiters.set(url, listeners = new Set());
        listeners.add(setLive);

        if (!askedUrls.has(url)) {
            capSet(askedUrls, ASKED_URL_MAX);
            askedUrls.add(url);
            if (queuedUrls.push(url) === 1) setTimeout(refreshQueued);
        }

        return () => {
            listeners!.delete(setLive);
            if (!listeners!.size) urlWaiters.delete(url);
        };
    }, [url, live, trusted]);

    return trusted ? live : undefined;
}

export function sizedMediaUrl(proxyUrl: string, size: number, type: AttachmentType) {
    if (!isTrustedDiscordMediaUrl(proxyUrl)) return "";
    try {
        const url = new URL(proxyUrl);
        url.searchParams.set("width", String(size));
        url.searchParams.set("height", String(size));
        if (type === "video") url.searchParams.set("format", "webp");
        return url.href;
    } catch {
        return "";
    }
}

export function stickerMediaUrl(stickerId: string, formatType: number, size = 64): string | null {
    const ext = STICKER_EXT[formatType];
    if (!ext || !isSnowflake(stickerId)) return null;
    const endpoint = window.GLOBAL_ENV?.MEDIA_PROXY_ENDPOINT;
    if (!endpoint) return null;
    const candidate = `https:${endpoint}/stickers/${stickerId}.${ext}?size=${size}`;
    return isTrustedDiscordMediaUrl(candidate) ? candidate : null;
}

function Thumb({ attachment, type }: { attachment: MessageAttachment; type: AttachmentType; }) {
    const src = useLiveUrl(attachment.proxy_url);
    const spoiler = isAttachmentSpoiler(attachment);
    const label = safeAttachmentLabel(attachment);
    if (!src) return <>{ATTACHMENT_LABELS[type]}</>;

    const thumbSrc = sizedMediaUrl(src, 32, type);
    const largeSrc = sizedMediaUrl(src, 240, type);
    if (!thumbSrc) return <>{ATTACHMENT_LABELS[type]}</>;

    return <Tooltip
        text={<div className={cl("thumb-card")}>
            <img className={cl("thumb-large")} src={largeSrc} alt={label} />
            <span className={cl("thumb-caption")}>{type === "video" ? "Video · " : ""}{label}</span>
        </div>}
        shouldShow={!spoiler && Boolean(largeSrc)}
    >
        {tip => <span {...tip} className={cl("thumb-wrap", { "thumb-video": type === "video" })}>
            <img
                className={cl("thumb", { "thumb-spoiler": spoiler })}
                src={thumbSrc}
                alt={spoiler ? "Spoiler attachment" : label}
                loading="lazy"
            />
            {type === "video" && !spoiler && <span className={cl("thumb-play")} aria-hidden="true" />}
        </span>}
    </Tooltip>;
}

export function ContextMediaGallery({ message }: { message: Message; }) {
    const visualAttachments = (message.attachments ?? []).filter(att => {
        const kind = getAttachmentType(att.content_type);
        return (kind === "image" || kind === "gif" || kind === "video") && isTrustedDiscordMediaUrl(att.proxy_url);
    });
    const stickers = (message.stickerItems ?? []).flatMap(sticker => {
        const url = stickerMediaUrl(sticker.id, sticker.format_type, 96);
        return url ? [{ id: sticker.id, name: sticker.name, url }] : [];
    });

    if (!visualAttachments.length && !stickers.length) return null;

    return <span className={cl("gallery")} onClick={e => e.stopPropagation()}>
        {visualAttachments.slice(0, 4).map(att => <GalleryTile key={att.id} attachment={att} />)}
        {stickers.slice(0, 2).map(sticker => (
            <span key={sticker.id} className={cl("gallery-tile")}>
                <img className={cl("gallery-img")} src={sticker.url} alt={sticker.name} loading="lazy" />
            </span>
        ))}
    </span>;
}

export function FullCardMedia({ message }: { message: Message; }) {
    const visualAttachments = (message.attachments ?? []).filter(att => {
        const kind = getAttachmentType(att.content_type);
        return (kind === "image" || kind === "gif" || kind === "video") && isTrustedDiscordMediaUrl(att.proxy_url);
    });
    const stickers = (message.stickerItems ?? []).flatMap(sticker => {
        const url = stickerMediaUrl(sticker.id, sticker.format_type, 96);
        return url ? [{ id: sticker.id, name: sticker.name, url }] : [];
    });

    if (!visualAttachments.length && !stickers.length) return null;

    return <div className={cl("tooltip-media")}>
        {visualAttachments.slice(0, 3).map(att => <CardMediaThumb key={att.id} attachment={att} />)}
        {stickers.slice(0, 1).map(sticker => (
            <span key={sticker.id} className={cl("tooltip-thumb-wrap")}>
                <img className={cl("tooltip-thumb")} src={sticker.url} alt={sticker.name} loading="lazy" />
            </span>
        ))}
    </div>;
}

function CardMediaThumb({ attachment }: { attachment: MessageAttachment; }) {
    const type = getAttachmentType(attachment.content_type);
    const src = useLiveUrl(attachment.proxy_url);
    const spoiler = isAttachmentSpoiler(attachment);
    if (!src) return null;

    const previewSrc = sizedMediaUrl(src, 144, type);
    if (!previewSrc) return null;

    return <span className={cl("tooltip-thumb-wrap")}>
        <img
            className={cl("tooltip-thumb", { "thumb-spoiler": spoiler })}
            src={previewSrc}
            alt={spoiler ? "Spoiler attachment" : attachment.filename}
            loading="lazy"
        />
        {type === "video" && !spoiler && <span className={cl("gallery-play")} aria-hidden="true" />}
        {spoiler && <span className={cl("gallery-spoiler-tag")}>SPOILER</span>}
    </span>;
}

function GalleryTile({ attachment }: { attachment: MessageAttachment; }) {
    const type = getAttachmentType(attachment.content_type);
    const src = useLiveUrl(attachment.proxy_url);
    const initiallySpoiler = isAttachmentSpoiler(attachment);
    const [revealed, setRevealed] = useState(!initiallySpoiler);

    if (!src) return null;
    const small = sizedMediaUrl(src, 96, type);
    const large = sizedMediaUrl(src, 260, type);
    if (!small) return null;

    const label = revealed ? attachment.filename : "Spoiler attachment (click to reveal)";

    return <Tooltip
        text={<div className={cl("thumb-card")}>
            <img className={cl("thumb-large")} src={large} alt={attachment.filename} />
            <span className={cl("thumb-caption")}>{type === "video" ? "Video · " : ""}{attachment.filename}</span>
        </div>}
        shouldShow={revealed && Boolean(large)}
    >
        {tip => <span
            {...tip}
            role={!revealed ? "button" : undefined}
            tabIndex={!revealed ? 0 : undefined}
            aria-label={!revealed ? label : undefined}
            className={cl("gallery-tile", { "gallery-tile-spoiler": !revealed })}
            onClick={e => {
                if (!revealed) {
                    e.preventDefault();
                    e.stopPropagation();
                    setRevealed(true);
                } else {
                    tip.onClick?.();
                }
            }}
            onKeyDown={e => {
                if (!revealed && (e.key === "Enter" || e.key === " ")) {
                    e.preventDefault();
                    e.stopPropagation();
                    setRevealed(true);
                }
            }}
        >
            <img
                className={cl("gallery-img", { "thumb-spoiler": !revealed })}
                src={small}
                alt={revealed ? attachment.filename : "Spoiler attachment"}
                loading="lazy"
            />
            {type === "video" && revealed && <span className={cl("gallery-play")} aria-hidden="true" />}
            {!revealed && <span className={cl("gallery-spoiler-tag")}>SPOILER</span>}
        </span>}
    </Tooltip>;
}

const CONTENT_CACHE_MAX = 300;
const contentCache = new Map<string, MessageContent | null>();

export function clearContentCache() {
    contentCache.clear();
    freshUrls.clear();
    askedUrls.clear();
    urlWaiters.clear();
    queuedUrls.length = 0;
}

export function getMessageContent(message: Message): MessageContent | null {
    const key = `${message.id}:${message.editedTimestamp ?? ""}:${message.content?.length ?? 0}:${message.attachments?.length ?? 0}:${message.embeds?.length ?? 0}:${message.call?.endedTimestamp ?? ""}:${settings.store.thumbnails}`;

    const cached = contentCache.get(key);
    if (cached !== undefined) return cached;

    const content = computeMessageContent(message);

    if (contentCache.size >= CONTENT_CACHE_MAX) contentCache.delete(contentCache.keys().next().value!);
    contentCache.set(key, content);

    return content;
}

function systemText(message: Message) {
    const target = message.mentions?.[0];

    switch (message.type) {
        case MessageType.RECIPIENT_ADD: return `added ${target ? displayName(target) : "someone"}`;
        case MessageType.RECIPIENT_REMOVE: return target && target !== message.author.id ? `removed ${displayName(target)}` : "left the group";
        case MessageType.CALL: return "started a call";
        case MessageType.CHANNEL_NAME_CHANGE: return `renamed the group to ${message.content}`;
        case MessageType.CHANNEL_ICON_CHANGE: return "changed the group icon";
        case MessageType.CHANNEL_PINNED_MESSAGE: return "pinned a message";
        default: return null;
    }
}

function isMissedCall(message: Message) {
    const me = UserStore.getCurrentUser()?.id;
    return message.author.id !== me && message.call?.endedTimestamp != null && !message.call.participants.includes(me);
}

function mediaDecoration(attachments: MessageAttachment[]): { media?: React.ReactNode; icon?: IconType; } {
    const types = attachments.map(a => getAttachmentType(a.content_type));
    const firstType = types[0];
    if (settings.store.thumbnails && (firstType === "image" || firstType === "video")) {
        return { media: <Thumb attachment={attachments[0]} type={firstType} /> };
    }
    const type = types.every(one => one === firstType) ? firstType : "file";
    return { icon: type };
}

function computeMessageContent(message: Message): MessageContent | null {
    if (message.type === MessageType.CALL && isMissedCall(message)) return { text: "Missed call", missed: true };

    const system = systemText(message);
    if (system) return { text: system, action: true };

    if (message.content) {
        const text = message.content.trim();
        if (GIF_ONLY.test(text)) return { text: "sent a GIF", icon: "gif", verb: true };

        const extra = message.attachments?.length ? mediaDecoration(message.attachments) : undefined;
        const link = LINK_ONLY.exec(text);
        if (link) return { text: message.embeds?.[0]?.rawTitle || link[1].replace(/^www\./, ""), ...extra };

        return { text: Parser.parseInlineReply(hideSpoilers(message.content)), ...extra };
    }

    const forwarded = message.messageSnapshots?.[0]?.message;
    if (forwarded) {
        const inner = computeMessageContent(forwarded as Message);
        return inner && { ...inner, verb: false, text: <>Forwarded: {inner.text}</> };
    }

    if (message.poll) return { text: `Poll: ${message.poll.question.text ?? ""}` };

    if (message.flags & MessageFlags.IS_VOICE_MESSAGE) {
        const seconds = (message.attachments?.[0] as MessageAttachment & { duration_secs?: number; })?.duration_secs;
        return { text: seconds ? `sent a voice message, ${formatDuration(seconds)}` : "sent a voice message", icon: "voice", verb: true };
    }

    if (message.attachments?.length) {
        const types = message.attachments.map(a => getAttachmentType(a.content_type));
        const count = types.length;
        const firstType = types[0];

        if (settings.store.thumbnails && (firstType === "image" || firstType === "video")) {
            return {
                text: <span className={cl("thumb-inline")}>
                    <Thumb attachment={message.attachments[0]} type={firstType} />
                    <span>{count > 1 ? `+${count - 1} ${ATTACHMENT_LABELS[firstType]}s` : firstType === "video" ? "Video" : "Image"}</span>
                </span>
            };
        }

        const type = types.every(one => one === firstType) ? firstType : "file";
        const text = count > 1 ? `sent ${count} ${ATTACHMENT_LABELS[type]}s`
            : type === "image" ? "sent an image"
                : `sent a ${ATTACHMENT_LABELS[type]}`;

        return { text, icon: type, verb: true };
    }

    if (message.stickerItems?.length) {
        const sticker = message.stickerItems[0];
        const stickerSrc = stickerMediaUrl(sticker.id, sticker.format_type, 32);
        if (!stickerSrc) return { text: "sent a sticker", icon: "sticker", verb: true };

        return {
            text: <span className={cl("thumb-inline")}>
                <img
                    className={cl("thumb")}
                    src={stickerSrc}
                    alt=""
                    loading="lazy"
                />
                <span>{sticker.name}</span>
            </span>
        };
    }

    const embed = message.embeds?.[0];
    if (!embed) return null;

    const embedText = embed.rawTitle || embed.rawDescription || embed.author?.name || embed.provider?.name;
    return embedText ? { text: embedText } : { text: "sent an embed", verb: true };
}

export function attachmentSummary(message: Message): string {
    const list = message.attachments;
    if (!list?.length) return "";
    if (list.length === 1) return safeAttachmentLabel(list[0]);
    const types = list.map(a => getAttachmentType(a.content_type));
    const first = types[0];
    const label = types.every(one => one === first) ? ATTACHMENT_LABELS[first] : "file";
    return `${list.length} ${label}s`;
}

export function hasMedia(message: Message | undefined): boolean {
    if (!message) return false;
    if (message.attachments?.length || message.stickerItems?.length) return true;
    if (message.embeds?.some(embed => embed.image || embed.video || embed.thumbnail)) return true;
    return Boolean(message.content && GIF_ONLY.test(message.content.trim()));
}

export function plainText(message: Message): string {
    if (message.content) return hideSpoilers(message.content);

    const forwarded = message.messageSnapshots?.[0]?.message;
    if (forwarded) return plainText(forwarded as Message);
    if (message.poll) return message.poll.question.text ?? "";

    if (message.attachments?.length) return message.attachments.map(safeAttachmentLabel).join(", ");
    return message.stickerItems?.[0]?.name || message.embeds?.[0]?.rawTitle || message.embeds?.[0]?.rawDescription || "";
}

const MAX_KEYWORD_TERMS = 24;
let keywordSource = "";
let keywordPatterns: RegExp[] = [];

const KEYWORD_HIGHLIGHT = "vc-message-peek-keyword";
const keywordRanges = new Highlight();

export function startKeywordHighlight() {
    CSS.highlights.set(KEYWORD_HIGHLIGHT, keywordRanges);
}

export function stopKeywordHighlight() {
    CSS.highlights.delete(KEYWORD_HIGHLIGHT);
    keywordRanges.clear();
}

export function markKeywords(root: HTMLElement) {
    const { keywords } = settings.store;
    if (!keywords) return undefined;

    if (keywords !== keywordSource) {
        keywordSource = keywords;
        keywordPatterns = keywords.split(",")
            .map(term => term.trim().slice(0, 64))
            .filter(Boolean)
            .slice(0, MAX_KEYWORD_TERMS)
            .map(term => new RegExp(`(?<![\\p{L}\\p{N}])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "giu"));
    }

    const ranges: Range[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);

    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const value = node.nodeValue ?? "";
        for (const pattern of keywordPatterns) {
            for (const found of value.matchAll(pattern)) {
                if (!found[0] || found.index == null) continue;

                const range = new Range();
                range.setStart(node, found.index);
                range.setEnd(node, found.index + found[0].length);
                ranges.push(range);
                keywordRanges.add(range);
            }
        }
    }

    return () => ranges.forEach(range => keywordRanges.delete(range));
}

export function isStale(timestamp: number) {
    const { staleAfter } = settings.store;
    return staleAfter > 0 && Date.now() - timestamp > staleAfter * HOUR;
}

export function formatRelativeTime(timestamp: number): string {
    const diff = Math.max(0, Date.now() - timestamp);
    const minutes = Math.floor(diff / 60000);
    const hours = Math.floor(diff / 3600000);
    const days = Math.floor(diff / 86400000);

    if (days >= 365) return `${Math.floor(days / 365)}y`;
    if (days >= 30) return `${Math.floor(days / 30)}mo`;
    if (days > 0) return `${days}d`;
    if (hours > 0) return `${hours}h`;
    return minutes < 1 ? "now" : `${minutes}m`;
}

export const REMIND_CHOICES = [
    { id: "hour", label: "1h", toast: "Saved with a 1-hour reminder" },
    { id: "evening", label: "Tonight", toast: "Saved for tonight at 8:00 PM" },
    { id: "tomorrow", label: "Tomorrow", toast: "Saved for tomorrow morning" }
] as const;

export type RemindChoiceId = typeof REMIND_CHOICES[number]["id"];

export function computeRemindTime(choice: RemindChoiceId): number {
    const now = new Date();
    if (choice === "hour") return now.getTime() + HOUR;

    const at = new Date(now);
    if (choice === "evening") {
        at.setHours(20, 0, 0, 0);
        if (at.getTime() - now.getTime() < 30 * 60 * 1000) at.setDate(at.getDate() + 1);
    } else {
        at.setDate(at.getDate() + 1);
        at.setHours(9, 0, 0, 0);
    }
    return at.getTime();
}

export function formatExactTimestamp(timestamp: number): string {
    const sent = new Date(timestamp);
    return sent.toLocaleString([], {
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit"
    });
}

export function formatTimestamp(timestamp: number) {
    switch (settings.store.timestampStyle) {
        case "clock": {
            const sent = new Date(timestamp);
            return sent.toDateString() === new Date().toDateString()
                ? sent.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
                : sent.toLocaleDateString([], { day: "numeric", month: "short" });
        }
        case "date": return new Date(timestamp).toLocaleDateString([], { day: "numeric", month: "short" });
        default: return formatRelativeTime(timestamp);
    }
}
