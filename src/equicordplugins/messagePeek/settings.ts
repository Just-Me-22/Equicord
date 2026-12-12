/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { Heading } from "@components/Heading";
import { OptionType } from "@utils/types";
import { React } from "@webpack/common";

function heading(text: string) {
    return {
        type: OptionType.COMPONENT as const,
        component: () => React.createElement(Heading, { tag: "h5", className: "vc-message-peek-group" }, text)
    };
}

export const settings = definePluginSettings({
    headingLine: heading("What the line says"),
    previewLines: {
        type: OptionType.SELECT,
        description: "How many lines a preview may use.",
        options: [
            { label: "One", value: "1", default: true },
            { label: "Two", value: "2" }
        ]
    },
    activityRule: {
        type: OptionType.SELECT,
        description: "When a conversation shows the person's activity instead of the last message.",
        options: [
            { label: "After an hour without messages", value: "switch", default: true },
            { label: "Never", value: "message" },
            { label: "Whenever they have one", value: "activity" }
        ]
    },
    timestampStyle: {
        type: OptionType.SELECT,
        description: "How the timestamp reads.",
        options: [
            { label: "How long ago", value: "relative", default: true },
            { label: "The time it was sent", value: "clock" },
            { label: "The date it was sent", value: "date" }
        ]
    },
    drafts: {
        type: OptionType.BOOLEAN,
        description: "Show unsent drafts in place of the last message.",
        default: false
    },
    typingIndicator: {
        type: OptionType.BOOLEAN,
        description: "Show who is typing in place of the last message.",
        default: false
    },
    callIndicator: {
        type: OptionType.BOOLEAN,
        description: "Show an ongoing call and how long it has been going.",
        default: false
    },
    thumbnails: {
        type: OptionType.BOOLEAN,
        description: "Show a thumbnail instead of the words \"1 image\". Hover it for a larger one.",
        default: false
    },
    senderAvatars: {
        type: OptionType.BOOLEAN,
        description: "Show the sender's avatar before their name.",
        default: false
    },

    headingUrgency: heading("What is worth your attention"),
    boldUnread: {
        type: OptionType.BOOLEAN,
        description: "Bold the preview of unread conversations.",
        default: false
    },
    unreadCount: {
        type: OptionType.BOOLEAN,
        description: "Show how many messages are unread.",
        default: false
    },
    keywords: {
        type: OptionType.STRING,
        description: "Highlight previews containing any of these words, separated by commas.",
        default: ""
    },
    staleAfter: {
        type: OptionType.SLIDER,
        description: "Fade previews older than this many hours.",
        markers: [0, 1, 3, 6, 12, 24, 48, 72],
        default: 0,
        stickToMarkers: true,
        componentProps: { onValueRender: (value: number) => value ? `${Math.round(value)} h` : "Off" }
    },

    headingPrivacy: heading("What stays out of sight"),
    hideMuted: {
        type: OptionType.BOOLEAN,
        description: "Hide message previews and timestamps for muted DMs and group chats.",
        default: false
    },
    hideInStreamerMode: {
        type: OptionType.BOOLEAN,
        description: "Hide message previews while Streamer Mode hides personal information.",
        default: false
    },
    blurPreviews: {
        type: OptionType.BOOLEAN,
        description: "Blur message previews until you hover them.",
        default: false
    },

    headingActions: heading("What you can do from a row"),
    fullTextTooltip: {
        type: OptionType.BOOLEAN,
        description: "Hovering a preview shows the whole message.",
        default: false
    },
    jumpToMessage: {
        type: OptionType.BOOLEAN,
        description: "Clicking the preview opens the conversation at that message.",
        default: false
    },
    quickReply: {
        type: OptionType.BOOLEAN,
        description: "Hovering a conversation offers a reply box.",
        default: false
    },
    quickReact: {
        type: OptionType.BOOLEAN,
        description: "Hovering a conversation offers a reaction to its last message.",
        default: false
    },
    markReadButton: {
        type: OptionType.BOOLEAN,
        description: "Hovering an unread conversation offers a mark-as-read button.",
        default: false
    },
    laterButton: {
        type: OptionType.BOOLEAN,
        description: "Hovering a conversation offers a read later button, when the ChannelPeek plugin is on. Saved messages show in its Catch Up.",
        default: false
    },
    translateButton: {
        type: OptionType.BOOLEAN,
        description: "Hovering a conversation offers a translate button, when the Translate plugin is on.",
        default: false
    },
    searchBox: {
        type: OptionType.BOOLEAN,
        description: "Add a box above the DM list that filters it by name, and by the last message of conversations whose preview has loaded.",
        default: false
    }
});
