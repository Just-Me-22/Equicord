/*
 * Vencord, a modification for Discord's desktop app
 * Copyright (c) 2023 Vendicated and contributors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

import { isPluginEnabled } from "@api/PluginManager";
import { definePluginSettings, migratePluginToSettings, Settings } from "@api/Settings";
import ErrorBoundary from "@components/ErrorBoundary";
import { getCustomColorString } from "@equicordplugins/customUserColors";
import { getNameColor } from "@plugins/editUsers/data";
import { useUserAvatarURL } from "@plugins/editUsers/images";
import showMeYourName from "@plugins/showMeYourName";
import { Devs, EquicordDevs } from "@utils/constants";
import { classNameFactory } from "@utils/css";
import { openUserProfile } from "@utils/discord";
import { isNonNullish } from "@utils/guards";
import { areArraysTheSame } from "@utils/react";
import definePlugin, { OptionType } from "@utils/types";
import { Channel, User } from "@vencord/discord-types";
import { AuthenticationStore, Avatar, GuildMemberStore, React, RelationshipStore, TypingStore, UsernameUtils, UserStore, useStateFromStores } from "@webpack/common";
import type { ReactNode } from "react";

import managedStyle from "./style.css?managed";

const cl = classNameFactory("vc-typing-tweaks-");
const settings = definePluginSettings({
    showAvatars: {
        type: OptionType.BOOLEAN,
        default: true,
        description: "Show avatars in the typing indicator"
    },
    showRoleColors: {
        type: OptionType.BOOLEAN,
        default: true,
        description: "Show role colors in the typing indicator"
    },
    alternativeFormatting: {
        type: OptionType.BOOLEAN,
        default: true,
        description: "Show a more useful message when several users are typing"
    },
    amITyping: {
        type: OptionType.BOOLEAN,
        default: false,
        restartNeeded: true,
        description: "Show your own typing indicator, including a private preview when SilentTyping hides it."
    }
});

let previewChannel: string | undefined;
let previewTimer: ReturnType<typeof setTimeout>;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

function setPreview(channelId?: string) {
    clearTimeout(previewTimer);
    if (channelId) previewTimer = setTimeout(clearPreview, 10_000);
    if (channelId === previewChannel) return;
    previewChannel = channelId;
    for (const listener of listeners) listener();
}

function clearPreview() {
    setPreview();
}

function usePrivatePreview(channelId?: string) {
    return React.useSyncExternalStore(subscribe, () => !!channelId && previewChannel === channelId);
}

function useTypingUsers(channel: Channel | undefined): User[] {
    const preview = usePrivatePreview(channel?.id);
    const typingUserIds = useStateFromStores(
        [TypingStore, AuthenticationStore, RelationshipStore],
        () => {
            if (channel == null) {
                return [];
            }

            const myId = AuthenticationStore.getId();
            const ids = Object.keys(TypingStore.getTypingUsers(channel.id));
            if (preview && myId && !ids.includes(myId)) ids.push(myId);
            return ids.filter(id => {
                if (!id || RelationshipStore.isBlockedOrIgnored(id)) return false;
                if (id === myId) return settings.store.amITyping;
                return true;
            });
        },
        [channel?.id, preview],
        areArraysTheSame
    );

    return typingUserIds
        .map(id => UserStore.getUser(id))
        .filter(isNonNullish);
}

interface SeveralUsersProps {
    users: User[];
    count: number;
    guildId: string | undefined;
}

export const buildSeveralUsers = ErrorBoundary.wrap(function ({ users, count, guildId }: SeveralUsersProps) {
    return (
        <>
            {users.slice(0, count).map(user => (
                <React.Fragment key={user.id}>
                    <TypingUser user={user} guildId={guildId} />
                    {", "}
                </React.Fragment>
            ))}
            and {count} others are typing...
        </>
    );
}, { noop: true });

interface TypingUserProps {
    user: User;
    guildId: string | undefined;
}

function getDisplayName(user: User, guildId: string | undefined) {
    if (isPluginEnabled(showMeYourName.name)) {
        const props = { user, guildId, type: "typingIndicator" } as const;
        const name = showMeYourName.getTypingMemberListProfilesReactionsVoiceNameElement(props)
            ?? showMeYourName.getTypingMemberListProfilesReactionsVoiceNameText(props);
        if (name) return name;
    }

    const nickname = guildId
        ? GuildMemberStore.getNick(guildId, user.id)
        : RelationshipStore.getNickname(user.id);

    return nickname || UsernameUtils.getName(user);
}

function typingUserColor(guildId: string | undefined, userId: string): string | undefined {
    if (!settings.store.showRoleColors) return;

    if (Settings.plugins.CustomUserColors.enabled) {
        const customColor = getCustomColorString(userId, true);
        if (customColor) return customColor;
    }

    return guildId ? GuildMemberStore.getMember(guildId, userId)?.colorString : undefined;
}

const TypingUser = ErrorBoundary.wrap(function TypingUser({ user, guildId }: TypingUserProps) {
    const avatarUrl = useUserAvatarURL(user, guildId, 128);
    const roleColor = typingUserColor(guildId, user.id);

    return (
        <strong
            className={cl("user")}
            role="button"
            onClick={() => openUserProfile(user.id)}
            style={{
                color: settings.store.showRoleColors ? getNameColor(user.id, roleColor) ?? roleColor : undefined,
            }}
        >
            {settings.store.showAvatars && (
                <Avatar
                    className={cl("avatar")}
                    size="SIZE_16"
                    src={avatarUrl} />
            )}
            {getDisplayName(user, guildId)}
        </strong>
    );
}, { noop: true });

interface TypingUsersProps {
    channel?: Channel;
    typingUsers?: string[];
    children: ReactNode;
}

function isUserName(child: ReactNode) {
    if (React.isValidElement(child)) {
        return child.type === "strong";
    }

    return child != null && typeof child !== "string";
}

const TypingUsers = ErrorBoundary.wrap(function TypingUsers({ channel, typingUsers, children }: TypingUsersProps) {
    const users = useTypingUsers(channel);
    const guildId = channel?.guild_id;

    if (settings.store.alternativeFormatting && (typingUsers?.length ?? 0) > 3 && users.length > 3) {
        return buildSeveralUsers({ users, count: users.length - 2, guildId });
    }

    if (!Array.isArray(children) || children.filter(isUserName).length > users.length) {
        return children;
    }

    let userIndex = 0;

    const content = children.map(child => {
        if (!isUserName(child)) {
            return child;
        }

        const user = users[userIndex++];
        return <TypingUser key={user.id} guildId={guildId} user={user} />;
    });

    return <span className={cl("line")}>{content}</span>;
}, { noop: true });

migratePluginToSettings(true, "TypingTweaks", "AmITyping", "amITyping");
export default definePlugin({
    name: "TypingTweaks",
    description: "Show avatars and role colours in the typing indicator",
    tags: ["Appearance", "Customisation"],
    authors: [Devs.zt, Devs.sadan, EquicordDevs.MrDiamond],
    settings,
    isModified: true,

    managedStyle,

    patches: [
        {
            find: "#{intl::SEVERAL_USERS_TYPING_STRONG}",
            replacement: {
                match: /(?<="aria-hidden":!0,children:)(\i)(?=\}\)\]\}\);.{0,900}?visibility:"hidden"\},"aria-hidden":!0,ref:\i,children:(\i)\})/,
                replace: "$1===$2?$self.renderTypingUsers({channel:arguments[0]?.channel,typingUsers:arguments[0]?.typingUsers,children:$1}):$1"
            }
        },
        {
            find: "isPreviewingOwnTypingIndicator:",
            predicate: () => settings.store.amITyping,
            group: true,
            replacement: [
                {
                    match: /\(0,\i\.\i\)\(\[\i\.\i\],\(\)=>\i\.\i\.getTypingUsers\((\i\.id)\)\)/,
                    replace: "$self.usePreviewMap($1,$&)"
                },
                {
                    match: /(?<=\.keys\(\))\.filter\((\i)=>\1!==\i\?\.id\)(?=\.reject\()/,
                    replace: ""
                },
                {
                    match: /(?<=typingUserIds:)(\i)(?=\}\))/,
                    replace: "$self.withSelf(arguments[0].channel.id,$1)"
                },
                {
                    match: /(?=\i\?\i\.default\.getUser\((\i)\)\?\.typingIndicatorStyle:)/,
                    replace: "$self.isSelf($1)||"
                },
                {
                    match: /(?=null!=(\i)&&null!=\i&&\i\.default\.track\(\i\.\i\.TYPING_INDICATOR_STYLE_SEEN,)/,
                    replace: "!$self.isSelf($1)&&"
                }
            ]
        }
    ],

    previewHiddenTyping(channelId: string) {
        if (settings.store.amITyping) setPreview(channelId);
    },

    usePreviewMap(channelId: string, users: Record<string, number>) {
        const preview = usePrivatePreview(channelId);
        const id = AuthenticationStore.getId();
        return preview && id ? { ...users, [id]: true } : users;
    },

    withSelf(channelId: string, ids: string[]) {
        const id = AuthenticationStore.getId();
        if (!id || (previewChannel !== channelId && !TypingStore.isTyping(channelId, id))) return ids;
        return [...ids, id];
    },

    isSelf: (userId: string) => userId === AuthenticationStore.getId(),

    flux: {
        TYPING_STOP_LOCAL({ channelId }) {
            if (previewChannel === channelId) clearPreview();
        },
        MESSAGE_CREATE({ channelId, message }) {
            if (previewChannel && previewChannel === channelId && message.author.id === AuthenticationStore.getId()) clearPreview();
        },
        CHANNEL_SELECT: clearPreview,
        LOGOUT: clearPreview
    },

    stop: clearPreview,

    renderTypingUsers: (props: TypingUsersProps) => <TypingUsers {...props} />
});
