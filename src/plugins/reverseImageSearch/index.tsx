/*
 * Vencord, a modification for Discord's desktop app
 * Copyright (c) 2022 Vendicated and contributors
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

import { findGroupChildrenByChildId, NavContextMenuPatchCallback } from "@api/ContextMenu";
import { OpenExternalIcon, SearchIcon } from "@components/Icons";
import { Devs } from "@utils/constants";
import definePlugin from "@utils/types";
import { Message } from "@vencord/discord-types";
import { ContextMenuApi, Menu } from "@webpack/common";

const Engines = {
    Google: "https://lens.google.com/uploadbyurl?url=",
    Yandex: "https://yandex.com/images/search?rpt=imageview&url=",
    SauceNAO: "https://saucenao.com/search.php?url=",
    IQDB: "https://iqdb.org/?url=",
    Bing: "https://www.bing.com/images/search?view=detailv2&iss=sbi&q=imgurl:",
    TinEye: "https://www.tineye.com/search?url=",
    ImgOps: "https://imgops.com/start?url="
} as const;

interface SearchableImage {
    url: string;
    label: string;
}

function search(src: string, engine: string) {
    open(engine + encodeURIComponent(src), "_blank");
}

function makeEngineItems(src: string, keyPrefix = "search-image") {
    return (
        <>
            {Object.keys(Engines).map(engine => {
                const key = `${keyPrefix}-${engine}`;
                return (
                    <Menu.MenuItem
                        key={key}
                        id={key}
                        label={engine}
                        leadingAccessory={{ type: "image", src: `https://icons.duckduckgo.com/ip3/${new URL(Engines[engine]).host}.ico` }}
                        action={() => search(src, Engines[engine])}
                    />
                );
            })}
            <Menu.MenuItem
                key={`${keyPrefix}-all`}
                id={`${keyPrefix}-all`}
                label="All"
                leadingAccessory={{ type: "icon", icon: OpenExternalIcon }}
                action={() => Object.values(Engines).forEach(e => search(src, e))}
            />
        </>
    );
}

function makeSearchItem(src: string) {
    return (
        <Menu.MenuItem
            label="Search Image"
            key="search-image"
            id="search-image"
            leadingAccessory={{ type: "icon", icon: SearchIcon }}
        >
            {makeEngineItems(src)}
        </Menu.MenuItem>
    );
}

function collectMessageImages(message: Message): SearchableImage[] {
    const seen = new Set<string>();
    const results: SearchableImage[] = [];

    const push = (url: string | undefined, label: string) => {
        if (!url || seen.has(url)) return;
        seen.add(url);
        results.push({ url, label });
    };

    const inspect = (m: Pick<Message, "attachments" | "embeds">) => {
        for (const att of m.attachments ?? []) {
            const ct = att.content_type?.toLowerCase() ?? "";
            const isVideo = ct.startsWith("video/") || ct.startsWith("audio/");
            const isImage = ct.startsWith("image/") || (!isVideo && att.width != null && att.height != null);
            if (!isImage) continue;
            push(att.url ?? att.proxy_url, att.filename || `Image ${results.length + 1}`);
        }
        for (const embed of m.embeds ?? []) {
            if (embed.image?.url || embed.image?.proxyURL) {
                push(embed.image.url ?? embed.image.proxyURL, embed.rawTitle || `Embed ${results.length + 1}`);
            }
            if (embed.thumbnail?.url || embed.thumbnail?.proxyURL) {
                push(embed.thumbnail.url ?? embed.thumbnail.proxyURL, embed.rawTitle || `Thumbnail ${results.length + 1}`);
            }
        }
    };

    inspect(message);
    for (const snap of message.messageSnapshots ?? []) {
        if (snap?.message) inspect(snap.message);
    }

    return results;
}

const messageContextMenuPatch: NavContextMenuPatchCallback = (children, props) => {
    if (props?.reverseImageSearchType !== "img") return;

    const src = props.itemHref ?? props.itemSrc;

    const group = findGroupChildrenByChildId("copy-link", children);
    group?.push(makeSearchItem(src));
};

const imageContextMenuPatch: NavContextMenuPatchCallback = (children, props) => {
    if (!props?.src) return;

    const group = findGroupChildrenByChildId("copy-native-link", children) ?? children;
    group.push(makeSearchItem(props.src));
};

export default definePlugin({
    name: "ReverseImageSearch",
    description: "Adds ImageSearch to image context menus",
    tags: ["Media", "Utility"],
    authors: [Devs.Ven, Devs.Nuckyz],
    searchTerms: ["ImageUtilities"],

    patches: [
        {
            find: "#{intl::MESSAGE_ACTIONS_MENU_LABEL}),shouldHideMediaOptions:",
            replacement: {
                match: /favoriteableType:\i,(?<=(\i)\.getAttribute\("data-type"\).+?)/,
                replace: (m, target) => `${m}reverseImageSearchType:${target}.getAttribute("data-role"),`
            }
        }
    ],
    contextMenus: {
        "message": messageContextMenuPatch,
        "image-context": imageContextMenuPatch
    },

    messagePopoverButton: {
        icon: SearchIcon,
        render(msg) {
            const images = collectMessageImages(msg);
            if (images.length === 0) return null;

            return {
                label: "Reverse Image Search",
                icon: SearchIcon,
                onClick: e => {
                    e.stopPropagation();
                    ContextMenuApi.openContextMenu(e, () => (
                        <Menu.Menu
                            navId="vc-reverse-image-search"
                            onClose={ContextMenuApi.closeContextMenu}
                            aria-label="Reverse Image Search"
                        >
                            {images.length === 1
                                ? makeEngineItems(images[0].url)
                                : images.map((img, i) => (
                                    <Menu.MenuItem
                                        key={`search-image-item-${i}`}
                                        id={`search-image-item-${i}`}
                                        label={img.label.length > 36 ? `${img.label.slice(0, 35)}...` : img.label}
                                        leadingAccessory={{ type: "image", src: img.url }}
                                    >
                                        {makeEngineItems(img.url, `search-image-${i}`)}
                                    </Menu.MenuItem>
                                ))}
                        </Menu.Menu>
                    ));
                }
            };
        }
    }
});
