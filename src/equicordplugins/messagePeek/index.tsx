/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { DecoratorProps } from "@api/MemberListDecorators";
import ErrorBoundary from "@components/ErrorBoundary";
import { Devs, EquicordDevs } from "@utils/constants";
import definePlugin from "@utils/types";

import { Actions, destroyUndoToast } from "./Actions";
import { startWatching, stopWatching } from "./hooks";
import { Decorator, PrivateChannelProps, SubText } from "./Preview";
import { clearSearch, useFilteredIds, withSearch } from "./Search";
import { settings } from "./settings";
import managedStyle from "./style.css?managed";

export default definePlugin({
    name: "MessagePeek",
    description: "Shows the last message preview and timestamp in the Direct Messages list.",
    dependencies: ["MemberListDecoratorsAPI"],
    tags: ["Appearance", "Chat"],
    authors: [Devs.prism, EquicordDevs.justjxke],
    settings,
    managedStyle,
    patches: [
        {
            find: "PrivateChannel.renderAvatar",
            replacement: [
                {
                    match: /,subText:\i\.isSystemDM\(\).{0,700}:null,(?=name:)/,
                    replace: ",subText:$self.renderSubText(arguments[0]),"
                },
                {
                    match: /withDisplayNameStyles:\i\}\)\}\),\(0,\i\.jsxs\)\("div",\{className:.{1,110}?,children:\[/,
                    replace: "$&$self.renderActions(arguments[0]),"
                }
            ]
        },
        {
            find: '"dm-quick-launcher"===',
            replacement: [
                {
                    match: /(?<=\i=)\(0,\i\.\i\)\(\[[^\]]+\],\(\)=>\{let \i=\i\.\i\.getPrivateChannelIds\(\);return[^;]+?\}\)/,
                    replace: "$self.useFilteredIds($&)"
                },
                {
                    match: /\{\.\.\.(\i),(?=density:\i,channels:\i,)/,
                    replace: "{...$1,children:$self.withSearch($1.children),"
                },
                {
                    match: /(?<=else \i=)"compact"===\i\?40:"default"===\i\?44:50/,
                    replace: "$self.rowHeight($&)"
                }
            ]
        }
    ],

    start() {
        startWatching();
    },

    stop() {
        destroyUndoToast();
        stopWatching();
        clearSearch();
    },

    useFilteredIds,
    withSearch,

    rowHeight(height: number) {
        return settings.store.previewLines === "2" ? height + 16 : height;
    },

    renderMemberListDecorator({ channel }: DecoratorProps) {
        return channel ? <Decorator channel={channel} /> : null;
    },

    renderActions({ channel, nameplate }: PrivateChannelProps) {
        return (
            <ErrorBoundary noop>
                <Actions key={channel.id} channel={channel} palette={nameplate?.palette} />
            </ErrorBoundary>
        );
    },

    renderSubText(props: PrivateChannelProps) {
        return (
            <ErrorBoundary noop>
                <SubText {...props} />
            </ErrorBoundary>
        );
    }
});
