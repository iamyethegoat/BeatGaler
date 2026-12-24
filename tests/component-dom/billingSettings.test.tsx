// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  account: vi.fn(), plan: vi.fn(), catalog: vi.fn(), checkout: vi.fn(), portalAvailable: vi.fn(), portalOpen: vi.fn(), embed: vi.fn(),
}));
vi.mock("@polar-sh/checkout/embed", () => ({ PolarEmbedCheckout: { create: api.embed } }));
vi.mock("../../src/features/auth/webSession", () => ({
  beginMfaSetup: vi.fn(), changeBeatGalerEmail: vi.fn(), changeBeatGalerPassword: vi.fn(),
  disableMfa: vi.fn(), disconnectOAuthProvider: vi.fn(), enableMfa: vi.fn(),
  getBeatGalerAccountInfo: api.account, getBeatGalerCurrentPlan: api.plan,
  getBeatGalerPlanCatalog: api.catalog, startBeatGalerCheckout: api.checkout,
  resolveBeatGalerCloudApi: vi.fn(() => new Promise<string>(() => {})),
  oauthBeatGalerAccount: vi.fn(),
}));
vi.mock("../../src/features/billing/billingPortal", async (original) => ({
  ...(await original<object>()), beatGalerPortalAvailable: api.portalAvailable, openBeatGalerPortal: api.portalOpen,
}));

import { SettingsHost as SettingsPanel } from "./settingsHost";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const catalog = [
  { id: "free", label: "Free", price: { amount_minor: 0, currency: "usd", interval: null, offer_id: null }, entitlements: { upload_project: false, early_access: false }, quotas: { max_beats: 20, max_project_zip_bytes: 0 } },
  { id: "paid_entry", label: "Producer", checkout_available: true, price: { amount_minor: 699, currency: "usd", interval: "month", offer_id: "entry" }, entitlements: { upload_project: true, early_access: false }, quotas: { max_beats: 100, max_project_zip_bytes: 1_000_000_000 } },
  { id: "highest_paid", label: "Studio", checkout_available: true, price: { amount_minor: 1199, currency: "usd", interval: "month", offer_id: "highest" }, entitlements: { upload_project: true, early_access: true }, quotas: { max_beats: null, max_project_zip_bytes: 1_900_000_000 } },
];
function plan(id = "free", initialCheckoutAllowed = true) {
  const definition = catalog.find(item => item.id === id)!;
  return { effective_plan_id: id, base_plan_id: id, label: definition.label, initial_checkout_allowed: initialCheckoutAllowed,
    quotas: definition.quotas, entitlements: definition.entitlements, effective_until: null,
    access: { commercialPlanId: id, commercialAccessPlanId: id === "free" ? null : id, commercialAccessState: id === "free" ? "none" : "paid",
      billing: { paidThrough: null, graceUntil: null, cancelAtPeriodEnd: false, nextPlanId: null, nextPlanEffectiveAt: null } } };
}
const props = { currentFolder: null, customCursorEnabled: true,
  onCustomCursorChanged: () => {}, telegramConnected: true, networkOnline: true, telegramUsername: null,
  onDisconnectTelegram: async () => {}, onClose: () => {}, onFolderChanged: () => {} };

// A plan that can be bought offers itself by name: "Get Producer", "Get Studio".
const isChoice = (button: HTMLButtonElement) => /^Get \S/.test(button.textContent?.trim() ?? "");

async function mount(extra: Partial<React.ComponentProps<typeof SettingsPanel>> = {}) {
  const host = document.createElement("div"); document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(<SettingsPanel {...props} {...extra}/>); await Promise.resolve(); });
  const click = async (label: string) => {
    const button = Array.from(host.querySelectorAll("button")).find(item => item.textContent?.trim() === label);
    expect(button, label).toBeTruthy();
    await act(async () => { button!.click(); await Promise.resolve(); });
    return button!;
  };
  return { host, click, close: async () => { await act(async () => root.unmount()); host.remove(); } };
}

describe("Settings commercial truth", () => {
  afterEach(() => { vi.useRealTimers(); });
  beforeEach(() => {
    vi.clearAllMocks(); localStorage.clear();
    window.history.replaceState(null, "", "/");
    api.catalog.mockResolvedValue(catalog);
    api.plan.mockResolvedValue(plan());
    api.account.mockResolvedValue({ id: "user", username: "user", providers: {}, plan: plan() });
    api.checkout.mockRejectedValue(new Error("provider secret error"));
    api.portalAvailable.mockResolvedValue(false);
    api.portalOpen.mockRejectedValue(new Error("portal closed in tests"));
  });

  it.each(["free", "paid_entry", "highest_paid"])("shows %s as current from /plans/me", async id => {
    api.plan.mockResolvedValue(plan(id));
    api.account.mockResolvedValue({ id: "user", username: "user", providers: {}, plan: plan(id) });
    const view = await mount();
    expect(view.host.querySelector('[data-testid="account-current-plan"]')?.textContent).toBe(catalog.find(item => item.id === id)!.label);
    await view.click("Plan");
    expect(view.host.querySelector('[data-testid="settings-current-plan"]')?.textContent).toBe(catalog.find(item => item.id === id)!.label);
    expect(view.host.querySelectorAll("button:disabled")).toBeTruthy();
    expect(view.host.textContent).toContain("USD 6.99 / month");
    expect(view.host.textContent).toContain("USD 11.99 / month");
    expect(view.host.textContent).not.toMatch(/Annual|YouTube|Bulk|product_id|price_id/);
    expect(view.host.textContent).not.toMatch(/Switch to Free|simulate/i);
    await view.close();
  });

  it("links to the single legal pages instead of carrying its own copy of them", async () => {
    const view = await mount();
    for (const [href, label] of [["/privacy", "Privacy Policy"], ["/terms", "Terms of Service"]]) {
      const link = view.host.querySelector(`a[href="${href}"]`);
      expect(link?.textContent).toBe(label); expect(link?.getAttribute("target")).toBe("_blank");
    }
    expect(view.host.textContent).not.toMatch(/Last updated|Developer or company name/);
    await view.close();
  });

  it("uses the effective access and the prices returned by the catalog", async () => {
    api.plan.mockResolvedValue({ ...plan("paid_entry"), base_plan_id: "free" });
    api.catalog.mockResolvedValue(catalog.map(item => ({
      ...item,
      price: { ...item.price, amount_minor: item.id === "paid_entry" ? 835 : item.price.amount_minor },
    })));
    const view = await mount();
    try {
      await view.click("Plan");
      const current = view.host.querySelector('[data-testid="settings-current-plan"]')?.closest("[data-plan]");
      expect(current?.getAttribute("data-plan")).toBe("paid_entry");
      expect(current?.textContent).toContain("Current plan");
      expect(current?.textContent).toContain("USD 8.35 / month");
      expect(view.host.textContent).not.toContain("USD 6.99 / month");
    } finally {
      await view.close();
    }
  });

  it("opens the plans after a checkout redirect and shows the paid plan only once the server confirms it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    window.history.replaceState(null, "", "/?billing=success");
    const view = await mount();
    expect(window.location.search).toBe("");
    expect(view.host.textContent).toContain("Payment received. Confirming your plan");
    expect(view.host.querySelector('[data-testid="settings-current-plan"]')?.textContent).toBe("Free");
    expect(Array.from(view.host.querySelectorAll("button")).filter(button => isChoice(button)).every(button => button.disabled)).toBe(true);
    api.plan.mockResolvedValue(plan("paid_entry", false));
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(view.host.textContent).toContain("Producer is active.");
    expect(view.host.querySelector('[data-testid="settings-current-plan"]')?.textContent).toBe("Producer");
    await view.close();
  });

  it("pays over the page and activates the plan without leaving Settings", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const events = new EventTarget();
    const embed = { close: vi.fn(), addEventListener: (type: string, listener: EventListener) => events.addEventListener(type, listener) };
    api.embed.mockResolvedValue(embed);
    api.checkout.mockResolvedValue({ url: "https://sandbox.polar.sh/checkout/polar_c_1", recovered: false });
    const view = await mount(); await view.click("Plan");
    const [producer] = Array.from(view.host.querySelectorAll("button")).filter(button => isChoice(button));
    await act(async () => { producer.click(); await vi.waitFor(() => expect(api.embed).toHaveBeenCalled()); });
    expect(api.checkout.mock.calls[0][0]).toBe("entry");
    expect(api.embed).toHaveBeenCalledWith("https://sandbox.polar.sh/checkout/polar_c_1", { theme: "dark" });
    expect(producer.textContent).toBe("Opening…");
    // Polar cobra: el plan sigue siendo Free hasta que el servidor lo confirma.
    await act(async () => { events.dispatchEvent(new CustomEvent("success", { cancelable: true })); await vi.advanceTimersByTimeAsync(0); });
    expect(embed.close).toHaveBeenCalledTimes(1);
    expect(view.host.textContent).toContain("Payment received. Confirming your plan");
    expect(view.host.querySelector('[data-testid="settings-current-plan"]')?.textContent).toBe("Free");
    api.plan.mockResolvedValue(plan("paid_entry", false));
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(view.host.textContent).toContain("Producer is active.");
    expect(view.host.querySelector('[data-testid="settings-current-plan"]')?.textContent).toBe("Producer");
    await view.close();
  });

  it("returns to the plans, ready to choose again, when the checkout is closed without paying", async () => {
    const events = new EventTarget();
    api.embed.mockResolvedValue({ close: vi.fn(), addEventListener: (type: string, listener: EventListener) => events.addEventListener(type, listener) });
    api.checkout.mockResolvedValue({ url: "https://sandbox.polar.sh/checkout/polar_c_1", recovered: false });
    const view = await mount(); await view.click("Plan");
    await view.click("Get Producer");
    await act(async () => { await vi.waitFor(() => expect(api.embed).toHaveBeenCalled()); });
    expect(Array.from(view.host.querySelectorAll("button")).some(button => button.textContent === "Opening…")).toBe(true);
    await act(async () => { events.dispatchEvent(new CustomEvent("close", { cancelable: true })); await new Promise(resolve => setTimeout(resolve, 0)); });
    const choices = Array.from(view.host.querySelectorAll("button")).filter(button => isChoice(button));
    expect(choices).toHaveLength(2);
    expect(choices.every(button => !button.disabled)).toBe(true);
    expect(view.host.textContent).not.toContain("Confirming your plan");
    expect(view.host.textContent).not.toContain("Checkout could not be opened");
    await view.close();
  });

  it("hides the provider's error and keeps the retry id stable when checkout cannot be opened", async () => {
    const view = await mount(); await view.click("Plan");
    await view.click("Get Producer");
    expect(api.checkout).toHaveBeenCalledTimes(1);
    expect(view.host.textContent).toContain("Checkout could not be opened");
    expect(view.host.textContent).not.toContain("provider secret error");
    await view.click("Get Producer");
    expect(api.checkout.mock.calls[0][1]).toBe(api.checkout.mock.calls[1][1]);
    await view.close();
  });

  it.each([
    ["another plan's checkout is still open", { code: "BILLING_CHECKOUT_UNRESOLVED_EXISTS", offerId: "highest", expiresAt: "2026-12-25T15:40:00Z" },
      /You already started a checkout for Studio\. Finish that one, or wait until .*2[456].* to choose another plan\./],
    ["the open checkout is for an offer no longer shown", { code: "BILLING_CHECKOUT_UNRESOLVED_EXISTS", offerId: "gone" },
      /You already started a checkout\. Finish that one, or wait until tomorrow to choose another plan\./],
    ["the payment provider does not answer", { code: "BILLING_CHECKOUT_UNVERIFIED" }, /couldn't check your earlier checkout\. Please try again in a minute/],
    ["the last checkout never opened", { code: "BILLING_CHECKOUT_AMBIGUOUS" }, /didn't open, and you weren't charged\. Please try again tomorrow/],
  ])("says what to do, and lets try again, when %s", async (_case, answer, message) => {
    api.checkout.mockRejectedValue(Object.assign(new Error("internal server text"), answer));
    const view = await mount(); await view.click("Plan");
    const button = await view.click("Get Producer");
    expect(view.host.querySelector('[data-tone="error"]')?.textContent).toMatch(message);
    expect(view.host.textContent).not.toContain("internal server text");
    expect(button.disabled).toBe(false);
    await view.close();
  });

  it("waits for the plan, instead of selling another one, when an earlier checkout was already paid", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    api.checkout.mockRejectedValue(Object.assign(new Error("paid"), { code: "BILLING_CHECKOUT_PAYMENT_PROCESSING" }));
    const view = await mount(); await view.click("Plan");
    await view.click("Get Studio");
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(view.host.textContent).toContain("Confirming your plan");
    expect(view.host.querySelector('[data-tone="error"]')).toBeNull();
    // The plan that was paid is not the one just chosen.
    api.plan.mockResolvedValue(plan("paid_entry", false));
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(view.host.textContent).toContain("Producer is active.");
    expect(api.embed).not.toHaveBeenCalled();
    await view.close();
  });

  it("explains why the plans opened at the beat limit and offers to empty the trash only when it holds beats", async () => {
    const trashed = [{ id: "t1", beat_name: "Old beat" }, { id: "t2", beat_name: "Older beat" }];
    const trashSource = { listBeats: vi.fn(async () => [...trashed]), restoreBeat: vi.fn(), purgeBeats: vi.fn(async () => trashed.splice(0).length) };
    const onTrashEmptied = vi.fn();
    const view = await mount({ plansEntry: { source: "beat_limit" }, trashSource: trashSource as never, onTrashEmptied });
    const reason = view.host.querySelector('[data-plans-reason="beat_limit"]');
    expect(reason?.textContent).toContain("You've reached your plan's beat limit");
    expect(reason?.textContent).toContain("the 2 beats in your Trash still count toward the limit");
    expect(view.host.querySelector('[data-testid="settings-current-plan"]')).toBeTruthy();
    await view.click("Empty trash");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(trashSource.purgeBeats).toHaveBeenCalledTimes(1);
    expect(onTrashEmptied).toHaveBeenCalledTimes(1);
    await view.close();

    const empty = await mount({ plansEntry: { source: "beat_limit" }, trashSource: { listBeats: async () => [], restoreBeat: vi.fn(), purgeBeats: vi.fn() } as never });
    expect(empty.host.querySelector('[data-plans-reason="beat_limit"]')?.textContent).toContain("Upgrade to keep adding beats.");
    expect(Array.from(empty.host.querySelectorAll("button")).some(button => button.textContent === "Empty trash")).toBe(false);
    await empty.close();

    const project = await mount({ plansEntry: { source: "project_locked" } });
    expect(project.host.querySelector('[data-plans-reason="project_locked"]')?.textContent).toContain("PROJECT uploads aren't included in your plan");
    await project.close();
  });

  it("keeps both Free upgrade choices wired to real checkout offers", async () => {
    const view = await mount(); await view.click("Plan");
    const choices = Array.from(view.host.querySelectorAll("button")).filter(button => isChoice(button));
    expect(choices).toHaveLength(2);
    await act(async () => { choices[0].click(); await Promise.resolve(); });
    await act(async () => { choices[1].click(); await Promise.resolve(); });
    expect(api.checkout.mock.calls.map(call => call[0])).toEqual(["entry", "highest"]);
    expect(view.host.querySelector('[data-testid="settings-current-plan"]')?.textContent).toBe("Free");
    await view.close();
  });

  it("hides Monthly / Yearly until Galer Cloud sells a yearly price", async () => {
    const view = await mount(); await view.click("Plan");
    expect(view.host.querySelector('[role="group"][aria-label="Billing"]')).toBeNull();
    expect(view.host.textContent).toContain("USD 6.99 / month");
    await view.close();
  });

  it("switches the cards to yearly prices and buys the yearly offer", async () => {
    // Polar's full prices are 83.88 and 143.88, with automatic discounts to 49 (first year) and 99 (every year).
    const year = { entry: [4900, 8388, true], highest: [9900, 14388, false] } as Record<string, [number, number, boolean]>;
    api.catalog.mockResolvedValue(catalog.map(item => item.id === "free" ? item : {
      ...item, prices: [item.price, { amount_minor: year[item.price.offer_id!][0], list_amount_minor: year[item.price.offer_id!][1], discount_first_year: year[item.price.offer_id!][2],
        currency: "usd", interval: "year", offer_id: `${item.price.offer_id}_year` }],
    }));
    const view = await mount(); await view.click("Plan");
    const group = view.host.querySelector('[role="group"][aria-label="Billing"]')!;
    expect(Array.from(group.querySelectorAll("button"), button => [button.textContent, button.getAttribute("aria-pressed")]))
      .toEqual([["Monthly", "true"], ["Yearly", "false"]]);
    expect(view.host.textContent).toContain("USD 6.99 / month");
    await view.click("Yearly");
    expect(view.host.textContent).toContain("4.09 / month");
    expect(view.host.textContent).toContain("Billed USD 49.00 yearly");
    expect(view.host.textContent).toContain("8.25 / month");
    expect(view.host.textContent).toContain("Billed USD 99.00 yearly");
    // Polar's full price struck through (per month, like the price) and the real saving in dollars per charge: 83.88 − 49 and 143.88 − 99.
    expect(Array.from(view.host.querySelectorAll(".bgst-plan-saving"), node => node.textContent))
      .toEqual(["USD 6.99Save USD 34.88 the first year", "USD 11.99Save USD 44.88 a year"]);
    const choices = Array.from(view.host.querySelectorAll("button")).filter(button => isChoice(button));
    await act(async () => { choices[1].click(); await Promise.resolve(); });
    // The price shown goes with the purchase: Galer Cloud charges nothing if Polar's price is no longer that one.
    expect(api.checkout.mock.calls.map(call => [call[0], call[2]])).toEqual([["highest_year", 9900]]);
    await view.close();
  });

  it("shows the new yearly price when it changed before paying, without charging the old one", async () => {
    let yearPrice = 4900;
    api.catalog.mockImplementation(async () => catalog.map(item => item.id === "free" ? item : {
      ...item, prices: [item.price, { amount_minor: item.id === "paid_entry" ? yearPrice : 9900, currency: "usd", interval: "year", offer_id: `${item.price.offer_id}_year` }],
    }));
    api.checkout.mockImplementation(async () => { yearPrice = 3900; throw Object.assign(new Error("changed"), { code: "BILLING_OFFER_PRICE_CHANGED" }); });
    const view = await mount(); await view.click("Plan"); await view.click("Yearly");
    expect(view.host.textContent).toContain("Billed USD 49.00 yearly");
    await view.click("Get Producer");
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(view.host.querySelector('[role="alert"]')?.textContent).toContain("The price just changed");
    expect(view.host.textContent).toContain("Billed USD 39.00 yearly");
    expect(api.embed).not.toHaveBeenCalled();
    await view.close();
  });

  it("opens a yearly subscriber on Yearly and says the plan is billed yearly", async () => {
    api.catalog.mockResolvedValue(catalog.map(item => item.id === "free" ? item : {
      ...item, prices: [item.price, { amount_minor: item.price.amount_minor * 10, currency: "usd", interval: "year", offer_id: `${item.price.offer_id}_year` }],
    }));
    const yearly = plan("paid_entry", false);
    yearly.access.billing = { ...yearly.access.billing, interval: "year" } as typeof yearly.access.billing;
    api.plan.mockResolvedValue(yearly);
    const view = await mount(); await view.click("Plan");
    expect(view.host.querySelector('[role="group"][aria-label="Billing"] [aria-pressed="true"]')?.textContent).toBe("Yearly");
    expect(view.host.textContent).toContain("Billed yearly");
    await view.close();
  });

  describe("a beta tester", () => {
    afterEach(() => { vi.restoreAllMocks(); });
    const BETA = { ends_at: Date.parse("2027-03-31T23:59:59Z"), notice_from: Date.parse("2027-03-18T00:00:00Z"), discount_from: Date.parse("2027-04-01T00:00:00Z"), discount_until: Date.parse("2027-04-15T00:00:00Z") };
    const pressed = (host: HTMLElement) => host.querySelector('[role="group"][aria-label="Billing"] [aria-pressed="true"]')?.textContent;
    const cards = (host: HTMLElement) => Object.fromEntries(Array.from(host.querySelectorAll<HTMLElement>(".bgst-plan"), card => [card.dataset.plan, card]));
    const choices = (host: HTMLElement) => Array.from(host.querySelectorAll("button")).filter(isChoice).map(button => button.textContent);
    /** Opens the plans on a day, as whoever `current` is; Polar's beta discount covers both yearly prices and no monthly one. */
    async function plansOn(day: string, current: object) {
      vi.spyOn(Date, "now").mockReturnValue(Date.parse(day));
      const year = { paid_entry: [4900, 8388, 2516], highest_paid: [9900, 14388, 4316] } as Record<string, number[]>;
      api.catalog.mockResolvedValue(catalog.map(item => item.id === "free" ? item : { ...item, prices: [item.price,
        { amount_minor: year[item.id][0], list_amount_minor: year[item.id][1], beta_amount_minor: year[item.id][2], discount_first_year: true, currency: "usd", interval: "year", offer_id: `${item.price.offer_id}_year` }] }));
      api.plan.mockResolvedValue({ ...current, beta: BETA });
      const view = await mount(); await view.click("Plan");
      return view;
    }

    it("in the discount's days the plans open on Yearly, where Producer and Studio have it, and Monthly keeps the normal prices", async () => {
      const view = await plansOn("2027-04-05T12:00:00Z", plan());
      expect(pressed(view.host)).toBe("Yearly");
      expect(cards(view.host).paid_entry.textContent).toContain("Billed USD 25.16 yearly");
      expect(cards(view.host).highest_paid.textContent).toContain("Billed USD 43.16 yearly");
      expect(Array.from(view.host.querySelectorAll(".bgst-plan-saving"), node => node.textContent))
        .toEqual(["USD 6.99Save USD 58.72 the first year — ends Apr 14", "USD 11.99Save USD 100.72 the first year — ends Apr 14"]);
      await view.click("Get Studio");
      expect(api.checkout.mock.calls.map(call => [call[0], call[2]])).toEqual([["highest_year", 4316]]);
      await view.click("Monthly");
      expect(cards(view.host).paid_entry.textContent).toContain("USD 6.99 / month");
      expect(cards(view.host).highest_paid.textContent).toContain("USD 11.99 / month");
      expect(view.host.querySelector(".bgst-plan-saving")).toBeNull();
      await view.close();
    });

    it("after the last day everything is as for anyone: Monthly first and the normal prices", async () => {
      const view = await plansOn("2027-04-15T00:00:00Z", plan());
      expect(pressed(view.host)).toBe("Monthly");
      await view.click("Yearly");
      expect(cards(view.host).paid_entry.textContent).toContain("Billed USD 49.00 yearly");
      await view.close();
    });

    it("while the beta gives Studio nothing is sold that it already has", async () => {
      const view = await plansOn("2027-03-20T12:00:00Z", { ...plan("highest_paid", true), base_plan_id: "free", access_source: "beta_tester", effective_until: BETA.ends_at });
      expect(cards(view.host).highest_paid.textContent).toContain("Beta tester · Studio free until Mar 31, 2027");
      expect(choices(view.host)).toEqual([]);
      await view.close();
    });

    it("a free month of Producer in those days does not hide the discount on it", async () => {
      const view = await plansOn("2027-04-05T12:00:00Z", { ...plan("paid_entry", true), base_plan_id: "free", access_source: "invited" });
      expect(cards(view.host).paid_entry.querySelector('[data-testid="settings-current-plan"]')).toBeTruthy();
      expect(choices(view.host)).toEqual(["Get Producer", "Get Studio"]);
      await view.close();
    });
  });

  it("fails closed when plan or catalog requests fail", async () => {
    api.plan.mockRejectedValue(new Error("offline")); api.catalog.mockRejectedValue(new Error("offline"));
    const view = await mount(); await view.click("Plan");
    expect(view.host.querySelector('[role="alert"]')?.textContent).toContain("Plan unavailable");
    expect(Array.from(view.host.querySelectorAll("button")).some(button => button.textContent === "Retry")).toBe(true);
    expect(view.host.textContent).toContain("Plan catalog unavailable");
    expect(view.host.textContent).not.toContain("USD 6.99");
    await view.close();
  });

  it("ignores a client-selected plan in local storage", async () => {
    localStorage.setItem("beatgaler:selected-plan", "highest_paid");
    const view = await mount(); await view.click("Plan");
    expect(view.host.querySelector('[data-testid="settings-current-plan"]')?.textContent).toBe("Free");
    await view.close();
  });

  it("blocks initial checkout for an existing subscriber", async () => {
    api.plan.mockResolvedValue(plan("paid_entry", false));
    const view = await mount(); await view.click("Plan");
    expect(view.host.textContent).toContain("Subscriber management is currently unavailable");
    // Nothing that cannot be used is drawn on the cards: no buy button, no dead label.
    expect(view.host.querySelectorAll("[data-plan] button")).toHaveLength(0);
    expect(api.checkout).not.toHaveBeenCalled();
    await view.close();
  });

  it("marks the current plan once and sends a subscriber to the portal; a lower plan says what it means first", async () => {
    api.plan.mockResolvedValue(plan("highest_paid", false));
    api.portalAvailable.mockResolvedValue(true);
    const view = await mount(); await view.click("Plan");
    const card = (id: string) => view.host.querySelector<HTMLElement>(`[data-plan="${id}"]`)!;
    const labels = (id: string) => Array.from(card(id).querySelectorAll("button"), button => button.textContent);
    expect(view.host.textContent!.split("Current plan")).toHaveLength(2);
    expect(card("highest_paid").textContent).toContain("Current plan");
    expect(labels("highest_paid")).toEqual(["Manage subscription"]);
    expect(labels("paid_entry")).toEqual(["Change plan"]);
    expect(view.host.textContent).not.toMatch(/Polar|unavailable in Web|does not delete/);

    await act(async () => { card("paid_entry").querySelector("button")!.click(); });
    expect(api.portalOpen).not.toHaveBeenCalled();
    expect(card("paid_entry").textContent).toContain("Your beats and PROJECT files stay.");
    expect(labels("paid_entry")).toEqual(["Continue", "Cancel"]);
    await view.click("Cancel");
    expect(card("paid_entry").textContent).not.toContain("Your beats and PROJECT files stay.");
    await view.click("Change plan"); await view.click("Continue");
    expect(api.portalOpen).toHaveBeenCalledTimes(1);
    expect(api.checkout).not.toHaveBeenCalled();
    await view.close();

    // Going up has nothing to warn about: the portal opens at once.
    api.plan.mockResolvedValue(plan("paid_entry", false));
    const lower = await mount(); await lower.click("Plan");
    await act(async () => { lower.host.querySelector<HTMLButtonElement>('[data-plan="highest_paid"] button')!.click(); await Promise.resolve(); });
    expect(api.portalOpen).toHaveBeenCalledTimes(2);
    await lower.close();
  });

  it("disables checkout when the validated provider is unavailable", async () => {
    api.catalog.mockResolvedValue(catalog.map(item => ({ ...item, checkout_available: false })));
    const view = await mount(); await view.click("Plan");
    expect(view.host.textContent).toContain("Checkout unavailable");
    expect(api.checkout).not.toHaveBeenCalled();
    await view.close();
  });

  it("shows pending and grace without promoting the future plan", async () => {
    const entry = plan("paid_entry", false);
    const state = { ...entry, access: { ...entry.access, commercialAccessState: "grace",
      billing: { ...entry.access.billing, graceUntil: Date.UTC(2026, 9, 31), nextPlanId: "highest_paid", nextPlanEffectiveAt: Date.UTC(2026, 10, 1) } } };
    api.plan.mockResolvedValue(state);
    api.account.mockResolvedValue({ id: "user", username: "user", providers: {}, plan: state });
    const view = await mount(); await view.click("Plan");
    expect(view.host.querySelector('[data-testid="settings-current-plan"]')?.textContent).toBe("Producer");
    expect(view.host.textContent).toContain("Payment issue");
    expect(view.host.textContent).toContain("Scheduled: Studio");
    await view.close();
  });
});
