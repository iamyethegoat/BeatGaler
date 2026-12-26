// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ checkout: vi.fn(), create: vi.fn() }));
vi.mock("../../src/features/auth/accountApi", () => ({ startBeatGalerCheckout: api.checkout }));
vi.mock("@polar-sh/checkout/embed", () => ({ PolarEmbedCheckout: { create: api.create } }));

import { awaitPaidPlan, openCheckout, plansEntryOnReturn } from "../../src/features/billing/checkout";

const KEY = "beatgaler:checkout:user:entry";
const POLAR_URL = "https://sandbox.polar.sh/checkout/polar_c_1";

/** Doble de la pieza de Polar: el pago abierto encima de la página, con sus eventos. */
function fakeEmbed() {
  const events = new EventTarget();
  const embed = {
    close: vi.fn(),
    addEventListener: (type: string, listener: EventListener) => events.addEventListener(type, listener),
    emit(type: string) { const event = new CustomEvent(type, { cancelable: true }); events.dispatchEvent(event); return event; },
  };
  api.create.mockResolvedValue(embed);
  return embed;
}
const settled = async <T>(promise: Promise<T>) => {
  let value: T | "pending" = "pending";
  void promise.then((result) => { value = result; });
  await new Promise((resolve) => setTimeout(resolve, 0));
  return value;
};

describe("checkout over the page", () => {
  beforeEach(() => {
    vi.clearAllMocks(); localStorage.clear();
    api.checkout.mockResolvedValue({ url: POLAR_URL, recovered: false });
  });

  it("opens Polar over the page and, once paid, stays in the app instead of following Polar's redirect", async () => {
    const embed = fakeEmbed();
    const redirect = vi.fn();
    const purchase = openCheckout("user", { id: "entry" }, redirect);
    expect(await settled(purchase)).toBe("pending");
    expect(api.create).toHaveBeenCalledWith(POLAR_URL, { theme: "dark" });
    expect(localStorage.getItem(KEY)).toBe(api.checkout.mock.calls[0][1]);
    embed.emit("confirmed");
    const success = embed.emit("success");
    expect(await purchase).toBe("paid");
    expect(success.defaultPrevented).toBe(true);
    expect(embed.close).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(redirect).not.toHaveBeenCalled();
  });

  it("returns to the plans when the checkout is closed, but not while a payment is processing", async () => {
    const processing = fakeEmbed();
    const first = openCheckout("user", { id: "entry" });
    await settled(first);
    processing.emit("confirmed"); processing.emit("close");
    expect(await settled(first)).toBe("pending");

    const idle = fakeEmbed();
    const second = openCheckout("user", { id: "entry" });
    await settled(second);
    idle.emit("close");
    expect(await second).toBe("closed");
    // Mismo identificador mientras la sesión siga abierta: el servidor no crea otra.
    expect(api.checkout.mock.calls[1][1]).toBe(api.checkout.mock.calls[0][1]);
  });

  it.each([
    ["the embed cannot be loaded", POLAR_URL, () => api.create.mockRejectedValue(new Error("blocked"))],
    ["the address is not Polar's", "https://pay.example.com/c/1", () => fakeEmbed()],
  ])("redirects to the checkout when %s", async (_case, url, arrange) => {
    arrange();
    api.checkout.mockResolvedValue({ url, recovered: false });
    const redirect = vi.fn();
    expect(await settled(openCheckout("user", { id: "entry" }, redirect))).toBe("pending");
    expect(redirect).toHaveBeenCalledWith(url);
  });

  it("asks for a new session when the server already closed the remembered one", async () => {
    fakeEmbed();
    localStorage.setItem(KEY, "old-request");
    api.checkout.mockRejectedValueOnce(Object.assign(new Error("expired"), { code: "BILLING_CHECKOUT_EXPIRED" }));
    await settled(openCheckout("user", { id: "entry" }));
    expect(api.checkout).toHaveBeenCalledTimes(2);
    expect(api.checkout.mock.calls[0][1]).toBe("old-request");
    expect(api.checkout.mock.calls[1][1]).not.toBe("old-request");
    expect(localStorage.getItem(KEY)).toBe(api.checkout.mock.calls[1][1]);
  });

  it("forgets a failed request and reports the failure without retrying on its own", async () => {
    api.checkout.mockRejectedValue(Object.assign(new Error("failed"), { code: "BILLING_CHECKOUT_FAILED" }));
    await expect(openCheckout("user", { id: "entry" })).rejects.toThrow("failed");
    expect(api.checkout).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(KEY)).toBeNull();
  });
});

describe("return from Polar by redirect", () => {
  it.each([
    ["success", "checkout"], ["return", "cancelled"], ["portal-return", "portal"],
  ])("?billing=%s opens the plans and leaves a clean address", (value, billingReturn) => {
    window.history.replaceState(null, "", `/gallery?billing=${value}&bgPage=2`);
    expect(plansEntryOnReturn()).toEqual({ source: "billing_return", billingReturn });
    expect(window.location.pathname + window.location.search).toBe("/gallery?bgPage=2");
    expect(plansEntryOnReturn()).toBeNull();
  });
});

describe("payment confirmation", () => {
  const plan = (id: string) => ({ effective_plan_id: id }) as Parameters<Parameters<typeof awaitPaidPlan>[1]>[0];
  const isPaid = (current: { effective_plan_id: string }) => current.effective_plan_id === "paid_entry";

  it("keeps asking the server until it confirms the plan; the payment alone grants nothing", async () => {
    const refresh = vi.fn().mockResolvedValueOnce(plan("free")).mockResolvedValueOnce(null).mockResolvedValue(plan("paid_entry"));
    const wait = vi.fn(async () => {});
    expect(await awaitPaidPlan(refresh, isPaid, () => false, wait)).toEqual(plan("paid_entry"));
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it("gives up after the wait and stops as soon as the gallery is closed", async () => {
    const refresh = vi.fn(async () => plan("free"));
    expect(await awaitPaidPlan(refresh, isPaid, () => false, async () => {})).toBeNull();
    expect(refresh).toHaveBeenCalledTimes(30);
    let closed = false;
    const short = vi.fn(async () => { closed = true; return plan("free"); });
    expect(await awaitPaidPlan(short, isPaid, () => closed, async () => {})).toBeNull();
    expect(short).toHaveBeenCalledTimes(1);
  });
});
