// @vitest-environment jsdom
// O1-5 y O1-7 — la galería abre la pantalla de planes por su cuenta (límite de beats, PROJECT fuera del plan) y la cierra cuando vuelve a haber sitio.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ plan: vi.fn() }));
vi.mock("../../src/features/auth/accountApi", async (original) => ({ ...(await original<object>()), getBeatGalerCurrentPlan: api.plan }));

import { mountEditHarness, type EditHarness } from "../helpers/catalogEditHarness";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const plan = (uploadProject: boolean) => ({ effective_plan_id: uploadProject ? "paid_entry" : "free", entitlements: { upload_project: uploadProject }, quotas: { max_beats: null, max_project_zip_bytes: null } });
const project = () => new File([new Uint8Array(64)], "session.zip", { type: "application/zip" });

let h: EditHarness | undefined;
beforeEach(() => { vi.useFakeTimers(); vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null); });
afterEach(async () => { vi.restoreAllMocks(); await h?.teardown(); h = undefined; vi.useRealTimers(); });

async function mount(current: ReturnType<typeof plan> | null) {
  if (current) api.plan.mockResolvedValue(current); else api.plan.mockRejectedValue(new Error("offline"));
  h = await mountEditHarness();
  await h.flush();
  const beat = h.scope().toBeat(h.scope().snapshot.blocks[0].items[0]);
  const saveProject = () => h!.scope().editor.saveWebDrawer({ kind: "edit", original: beat, updated: beat, files: { PROJECT: project() }, artworkRemoved: false, onProgress: () => {} });
  return { h, beat, saveProject };
}

describe("gallery → plans screen", () => {
  it("a PROJECT outside the plan opens the plans and uploads nothing", async () => {
    const { h, saveProject } = await mount(plan(false));
    const mark = h.mark();
    let refusal: unknown;
    await act(async () => { try { await saveProject(); } catch (error) { refusal = error; } });
    expect(String(refusal)).toContain("PROJECT uploads aren't included in your plan.");
    expect(h.scope().settings.entry).toEqual({ plans: { source: "project_locked" } });
    expect(h.writes(mark)).toEqual([]);
  });

  it.each([["the plan includes PROJECT", plan(true)], ["the plan is not known yet", null]])("lets the server decide when %s", async (_case, current) => {
    const { h, saveProject } = await mount(current);
    const mark = h.mark();
    await act(async () => { void Promise.resolve(saveProject()).catch(() => {}); await vi.advanceTimersByTimeAsync(50); });
    expect(h.scope().settings.entry).toBeNull();
    expect(h.writes(mark).length).toBeGreaterThan(0);
  });

  it("closes the plans it opened on its own once there is room again, and leaves alone the ones the user opened", async () => {
    const { h } = await mount(plan(false));
    await act(async () => { h.scope().settings.openPlans("beat_limit"); });
    expect(h.scope().settings.entry).toEqual({ plans: { source: "beat_limit" } });
    await act(async () => { h.scope().settings.onCapacityChanged(); });
    expect(h.scope().settings.entry).toBeNull();

    await act(async () => { h.scope().settings.openPlans("upgrade_button"); });
    await act(async () => { h.scope().settings.onCapacityChanged(); });
    expect(h.scope().settings.entry).toEqual({ plans: { source: "upgrade_button" } });
    await act(async () => { h.scope().settings.setShowSettings(false); });
    expect(h.scope().settings.entry).toBeNull();
    await act(async () => { h.scope().settings.setShowSettings(true); });
    expect(h.scope().settings.entry).toEqual({});
  });
});
