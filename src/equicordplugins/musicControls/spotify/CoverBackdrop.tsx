/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { classes } from "@utils/misc";
import { React, useStateFromStores } from "@webpack/common";

import { settings } from "../settings";
import { SpotifyStore } from "./SpotifyStore";

export function SpotifyCoverBackdrop({ children }: { children: React.ReactNode; }) {
    const { spotifyCoverBackdrop, spotifyCoverBlur, spotifyCoverStrength } = settings.use(["spotifyCoverBackdrop", "spotifyCoverBlur", "spotifyCoverStrength"]);
    const cover = useStateFromStores([SpotifyStore], () => SpotifyStore.track?.album?.image?.url ?? null);
    const on = spotifyCoverBackdrop && !!cover;

    const style = on ? {
        "--vc-spotify-backdrop-image": `url(${JSON.stringify(cover)})`,
        "--vc-spotify-backdrop-blur": `${spotifyCoverBlur}px`,
        "--vc-spotify-backdrop-strength": spotifyCoverStrength / 100
    } as React.CSSProperties : undefined;

    return (
        <div className={classes("vc-spotify-backdrop", on && "vc-spotify-backdrop-on")} style={style}>
            {children}
        </div>
    );
}
