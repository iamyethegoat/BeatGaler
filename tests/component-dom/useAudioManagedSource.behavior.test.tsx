// @vitest-environment jsdom
// iPhone: Safari solo abre ManagedMediaSource (streaming de MP3) en un <audio> con `disableRemotePlayback`, puesto antes de asignarle la fuente.
// El motor real (useAudio) con un <audio> y un ManagedMediaSource en memoria; con MediaSource normal no se toca.
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeAudio } from "../helpers/fakeAudio";
import { FakeManagedMediaSource, FakeMediaSource } from "../helpers/fakeMediaSource";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("../../src/platform", () => ({ platform: { media: { resolveUrl: (path: string) => path, releasePlayback: vi.fn() } } }));

/** Como el navegador: al recibir la URL de una fuente MSE, la abre (o no: ver FakeMediaSource.attach). */
const objects = new Map<string, FakeMediaSource>();
class SourceAudio extends FakeAudio {
  disableRemotePlayback?: boolean;
  constructor() { // `src` es un campo en FakeAudio: aquí pasa a ser una propiedad que avisa a la fuente
    super(); let current = "";
    Object.defineProperty(this, "src", { get: () => current, set: (url: string) => { current = url; objects.get(url)?.attach(this); } });
  }
}

let root: Root | null = null;
afterEach(async () => { if (root) await act(async () => root?.unmount()); root = null; objects.clear(); FakeAudio.instances = []; vi.unstubAllGlobals(); vi.resetModules(); });

async function playThrough(source: FakeMediaSource) {
  vi.stubGlobal("Audio", SourceAudio);
  const { useAudio } = await import("../../src/hooks/useAudio");
  let engine!: ReturnType<typeof useAudio>;
  function Probe() { engine = useAudio(); return null; }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root?.render(<Probe />));
  objects.set("blob:stream", source);
  await act(async () => { engine.play("beat-1", ["blob:stream"]); await Promise.resolve(); });
  return FakeAudio.instances[0] as SourceAudio;
}

describe("useAudio con la fuente de streaming del navegador", () => {
  it("iPhone (solo ManagedMediaSource): el audio lleva disableRemotePlayback antes de la fuente y esta se abre", async () => {
    vi.stubGlobal("MediaSource", undefined); vi.stubGlobal("ManagedMediaSource", FakeManagedMediaSource);
    const source = new FakeManagedMediaSource();
    const audio = await playThrough(source);
    expect(audio.src).toBe("blob:stream"); expect(audio.disableRemotePlayback).toBe(true); expect(source.readyState).toBe("open");
  });
  it("con MediaSource (ordenador, Android) el audio queda como estaba", async () => {
    vi.stubGlobal("MediaSource", FakeMediaSource); vi.stubGlobal("ManagedMediaSource", FakeManagedMediaSource);
    const source = new FakeMediaSource();
    const audio = await playThrough(source);
    expect(audio.disableRemotePlayback).toBeUndefined(); expect(source.readyState).toBe("open");
  });
});
