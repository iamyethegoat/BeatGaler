// @vitest-environment jsdom
// P-1: el permiso que el Publisher pide a Google, con un Google de mentira, y su entrada en la tarjeta.
// La subida del vídeo está en youtubeUpload.test.ts.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Beat } from "../../src/types";

const read = "https://www.googleapis.com/auth/youtube.readonly";
const upload = "https://www.googleapis.com/auth/youtube.upload";
const both = `${read} ${upload}`;

afterEach(() => {
  delete (window as { google?: unknown }).google;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function access({ clientId = "test-client" } = {}) {
  vi.resetModules();
  vi.stubEnv("VITE_YOUTUBE_OAUTH_CLIENT_ID", clientId);
  let config: { scope: string; callback(response: unknown): Promise<void> | void } | undefined;
  const requestAccessToken = vi.fn();
  const revoke = vi.fn((_token: string, done: (r: { successful: boolean }) => void) => done({ successful: true }));
  (window as { google?: unknown }).google = { accounts: { oauth2: { initTokenClient: (value: typeof config) => { config = value; return { requestAccessToken }; }, revoke } } };
  const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ items: [{ id: "UCtest", snippet: { title: "Test" } }], pageInfo: { totalResults: 1 } }) });
  vi.stubGlobal("fetch", fetcher);
  const api = await import("../../src/features/publishing/youtubeAccess");
  const asked = () => vi.waitFor(() => expect(requestAccessToken).toHaveBeenCalled());
  return { api, fetcher, revoke, requestAccessToken, asked, callback: (r: unknown) => config!.callback(r), scopes: () => config!.scope };
}

describe("permiso de Google para YouTube", () => {
  it("la primera vez deja elegir la cuenta; al reconectar un canal recordado no lo vuelve a preguntar", async () => {
    const s = await access();
    void s.api.connectYouTube(new AbortController().signal).catch(() => {});
    await s.asked();
    expect(s.requestAccessToken).toHaveBeenLastCalledWith({ prompt: "select_account" });
    void s.api.connectYouTube(new AbortController().signal, true).catch(() => {});
    await vi.waitFor(() => expect(s.requestAccessToken).toHaveBeenCalledTimes(2));
    expect(s.requestAccessToken).toHaveBeenLastCalledWith({ prompt: "" });
  });
  it("pide exactamente dos permisos y lee solo la identificación del canal", async () => {
    const s = await access();
    const pending = s.api.connectYouTube(new AbortController().signal);
    await s.asked();
    await s.callback({ access_token: "temporary", expires_in: 3600, scope: both });
    const session = await pending;
    expect(s.scopes()).toBe(both);
    expect(session.channel).toEqual({ id: "UCtest", name: "Test", avatarUrl: null });
    expect(session.expiresAt).toBeGreaterThan(Date.now());
    const [url, init] = s.fetcher.mock.calls[0];
    expect(url).toContain("https://www.googleapis.com/youtube/v3/channels?");
    expect(url).toContain("fields=items(id,snippet(title,thumbnails(default(url))))");
    expect(init.headers.Authorization).toBe("Bearer temporary");
    await s.api.revokeYouTube(session.token);
    expect(s.revoke).toHaveBeenCalledWith("temporary", expect.any(Function));
  });
  it("rechaza un consentimiento incompleto sin leer datos del canal", async () => {
    const s = await access();
    const pending = s.api.connectYouTube(new AbortController().signal);
    const assertion = expect(pending).rejects.toThrow("Grant both");
    await s.asked();
    await s.callback({ access_token: "temporary", expires_in: 3600, scope: upload });
    await assertion;
    expect(s.fetcher).not.toHaveBeenCalled();
  });
  it("rechaza un permiso caducado o inválido antes de llamar a Google", async () => {
    const s = await access();
    const pending = s.api.connectYouTube(new AbortController().signal);
    const assertion = expect(pending).rejects.toThrow("invalid session expiry");
    await s.asked();
    await s.callback({ access_token: "temporary", expires_in: 0, scope: both });
    await assertion;
    expect(s.fetcher).not.toHaveBeenCalled();
  });
  it("rechaza una cuenta de Google sin un único canal", async () => {
    const s = await access();
    s.fetcher.mockResolvedValue({ ok: true, json: async () => ({ items: [], pageInfo: { totalResults: 0 } }) });
    const pending = s.api.connectYouTube(new AbortController().signal);
    const assertion = expect(pending).rejects.toThrow("exactly one accessible YouTube channel");
    await s.asked();
    await s.callback({ access_token: "temporary", expires_in: 3600, scope: both });
    await assertion;
  });
  it("ignora la respuesta de Google que llega después de cancelar", async () => {
    const s = await access();
    const controller = new AbortController();
    const pending = s.api.connectYouTube(controller.signal);
    const assertion = expect(pending).rejects.toThrow("cancelled");
    await s.asked();
    controller.abort();
    await assertion;
    await s.callback({ access_token: "temporary", expires_in: 3600, scope: both });
    expect(s.fetcher).not.toHaveBeenCalled();
  });
  it("sin cliente de Google no abre nada", async () => {
    {
      const s = await access({ clientId: "" });
      await expect(s.api.connectYouTube(new AbortController().signal)).rejects.toThrow("not available in this environment");
      await expect(s.api.prepareYouTubeAccess()).rejects.toThrow("not available in this environment");
      expect(s.requestAccessToken).not.toHaveBeenCalled();
      expect(document.querySelector('script[src*="accounts.google.com"]')).toBeNull();
    }
  });
  it("el cliente de Google es el único interruptor del Publisher, también fuera de desarrollo", async () => {
    vi.resetModules();
    vi.stubEnv("DEV", false);
    vi.stubEnv("VITE_YOUTUBE_OAUTH_CLIENT_ID", "");
    expect((await import("../../src/features/publishing/publisherSwitch")).publisherEnabled).toBe(false);
    vi.resetModules();
    vi.stubEnv("VITE_YOUTUBE_OAUTH_CLIENT_ID", "test-client");
    expect((await import("../../src/features/publishing/publisherSwitch")).publisherEnabled).toBe(true);
  });
});

describe("entrada «Upload to YouTube» de la tarjeta", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const beat = { id: "beat-1", name: "Mi Beat", bpm: "120", key: "Cm", tags: ["trap"], rating: 3, cloud_status: "SYNCED", path: "", added_at: 1 } as unknown as Beat;
  const fn = () => undefined;

  async function menuLabels(onUpload?: (beat: Beat) => void, bulk?: () => void) {
    const { CatalogBeatCard } = await import("../../src/features/library/catalog/CatalogBeatCards");
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => { root.render(<CatalogBeatCard beat={beat} playbackInteractive playing={false} selected={Boolean(bulk)} selectedCount={bulk ? 3 : 0} selectMode={Boolean(bulk)}
      onBulkEdit={fn} onBulkDelete={fn} onPlay={fn} onDetail={fn} onEdit={fn} onDelete={fn} onAddToQueue={fn} onCloudFiles={fn} onToggleSelect={fn} onUpload={onUpload} onBulkUpload={bulk} />); });
    await act(async () => { host.querySelector('[data-beat-card-id="beat-1"]')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })); });
    // Las entradas «Coming soon» (apagadas) no cuentan: aquí se miran las acciones reales del menú.
    const items = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].filter((node) => node.getAttribute("aria-disabled") !== "true");
    const labels = items.map((node) => node.textContent);
    const click = async (label: string) => { await act(async () => { items.find((node) => node.textContent === label)!.click(); }); };
    return { labels, click, done: async () => { await act(async () => { root.unmount(); }); host.remove(); } };
  }

  it("no aparece donde el Publisher no está disponible", async () => {
    const menu = await menuLabels();
    expect(menu.labels).toContain("Download");
    expect(menu.labels).not.toContain("Upload to YouTube");
    await menu.done();
  });
  it("aparece cuando el Publisher está disponible y abre la publicación de ese beat", async () => {
    const onUpload = vi.fn();
    const menu = await menuLabels(onUpload);
    expect(menu.labels).toContain("Upload to YouTube");
    await menu.click("Upload to YouTube");
    expect(onUpload).toHaveBeenCalledExactlyOnceWith(beat);
    await menu.done();
  });
  it("con varios beats seleccionados, el menú publica la selección entera", async () => {
    const onUpload = vi.fn(), bulk = vi.fn();
    const menu = await menuLabels(onUpload, bulk);
    expect(menu.labels).toEqual(["Edit all", "Upload to YouTube", "Remove all"]);
    await menu.click("Upload to YouTube");
    expect(bulk).toHaveBeenCalledOnce();
    expect(onUpload).not.toHaveBeenCalled();
    await menu.done();
  });
});
