import { isPhone } from "../../lib/phone";
// The web Publisher exists only in a build that names its Google client (`VITE_YOUTUBE_OAUTH_CLIENT_ID`): its single switch.
export const youtubeClientId = String(import.meta.env.VITE_YOUTUBE_OAUTH_CLIENT_ID ?? "").trim();
export const publisherEnabled = youtubeClientId !== "";
/** The Publisher needs a wide screen: on a phone the gallery says so instead of opening it. */
export const PUBLISHER_NEEDS_COMPUTER = { title: "Open BeatGaler on a computer", message: "Publishing to YouTube is available on a computer." };
export const publisherFitsScreen = () => !isPhone();
