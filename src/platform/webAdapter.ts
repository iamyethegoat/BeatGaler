import type { PlatformAdapter } from "./contracts";
import { getWebClientId } from "../lib/webClientId";
import { pickWebSlotFile, webImportPort } from "./webImport";
import { playTrace } from "../features/playback/playTrace";
import {
  beginWebPlaybackIntent,
  invalidateAllWebPlaybackIntents,
  invalidateWebPlaybackIntentForBeat,
  rememberPreparedWebPlaybackUrl,
} from "../features/playback/webPlaybackIntent";

const WEB_INCOMPLETE_WARNINGS_KEY = "beatgaler:web-incomplete-warnings:v1"; const WEB_CUSTOM_CURSOR_KEY = "beatgaler:web-custom-cursor:v1";
function readBooleanPreference(key: string, fallback: boolean): boolean { try { const value = window.localStorage.getItem(key); return value === null ? fallback : value === "true"; } catch { return fallback; } }
function writeBooleanPreference(key: string, value: boolean): void { try { window.localStorage.setItem(key, String(value)); } catch {} }
function unavailable(feature: string): never { throw new Error(`${feature} is not available in BeatGaler Web yet.`); }

export const webAdapter: PlatformAdapter = {
  kind: "web",
  preferences: {
    async load() { return { beats_folder: null, incomplete_warnings_enabled: readBooleanPreference(WEB_INCOMPLETE_WARNINGS_KEY, true), custom_cursor_enabled: readBooleanPreference(WEB_CUSTOM_CURSOR_KEY, true), beatgaler_user_id: getWebClientId(), telegram_cloud_connected: true, telegram_cloud_username: null }; },
    async setIncompleteWarnings(enabled) { writeBooleanPreference(WEB_INCOMPLETE_WARNINGS_KEY, enabled); }, async setCustomCursor(enabled) { writeBooleanPreference(WEB_CUSTOM_CURSOR_KEY, enabled); },
  },
  trash: {
    async moveBeats() { return unavailable("Galer Cloud trash"); },
    async listBeats() { return unavailable("Galer Cloud trash"); },
    async restoreBeat() { return unavailable("Galer Cloud trash"); },
    async purgeBeats() { return unavailable("Galer Cloud trash"); },
  },
  media: {
    resolveUrl(source) { return source; },
    async preparePlayback(beat) {
      const intent = beginWebPlaybackIntent(beat.id);
      if (beat.playback_path.startsWith("blob:")) {
        playTrace("ADAPTER_LOCAL_BLOB", { beat_id: beat.id, intent_id: intent.id });
        rememberPreparedWebPlaybackUrl(beat.playback_path, intent);
        return { url: beat.playback_path, completed: Promise.resolve() };
      }
      throw new Error("This MASTER must be migrated before it can play on Web.");
    },
    async loadArtwork() { return null; },
    releasePlayback(beatId) { invalidateWebPlaybackIntentForBeat(beatId); },
  },
  external: { async openUrl(url) { window.open(url, "_blank", "noopener,noreferrer"); } },
  account: { async getInstallationId() { return getWebClientId(); } },
  cloudData: {
    async commitImportedBeat() { return unavailable("Galer Cloud import"); },
    async disconnect() { invalidateAllWebPlaybackIntents(); },
  },
  editor: {
    pickFile: pickWebSlotFile,
    async commit() { return unavailable("Galer Cloud edits"); },
  },
  importer: webImportPort,
};
