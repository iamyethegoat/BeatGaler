// @vitest-environment jsdom
// Pagar con impuesto: el desglose, la tarjeta y lo que pasa después. Stripe.js es un doble que se carga como el de verdad (una etiqueta <script>);
// el servidor, una lista de respuestas de los dos cobros (cloud-server/store/tax-payment.js).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CardPaymentState } from "../../src/features/store/pay/CardPayment";
import { ShareApiError } from "../../src/share/shareApi";

const BILL = { priceMinor: 2900, taxName: "VAT", rateBps: 1900, taxMinor: 551, country: "DE" };
const state = (status: CardPaymentState["status"], problem: string | null = null): CardPaymentState => ({ status, problem, action: null });
const bankAsks = (clientSecret: string, account: string | null): CardPaymentState => ({ status: "ACTION", problem: null, action: { clientSecret, account } });
type Answer = CardPaymentState | Error;

let root: Root, host: HTMLDivElement, CardPayment: typeof import("../../src/features/store/pay/CardPayment").CardPayment;
let stripe: ReturnType<typeof fakeStripe>, loads: ("ok" | "fails")[], scripts: string[];

function fakeStripe() {
  const fake = {
    opened: [] as [string, unknown][], options: null as Record<string, unknown> | null, mounted: 0, submitError: undefined as undefined | { type: string; message: string },
    next: vi.fn(async (_input: { clientSecret: string }) => ({})),
    open(key: string, options?: unknown) {
      fake.opened.push([key, options]);
      return {
        elements: (given: Record<string, unknown>) => {
          fake.options = given;
          return { submit: async () => ({ error: fake.submitError }), create: () => ({ on: (event: string, then: () => void) => { if (event === "ready") queueMicrotask(then); }, mount: () => { fake.mounted += 1; }, destroy: () => { fake.mounted -= 1; } }) };
        },
        createPaymentMethod: async () => ({ paymentMethod: { id: "pm_1" } }),
        handleNextAction: fake.next,
      };
    },
  };
  return fake;
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.resetModules(); // cada prueba carga Stripe.js por primera vez
  ({ CardPayment } = await import("../../src/features/store/pay/CardPayment"));
  stripe = fakeStripe(); loads = []; scripts = [];
  const append = document.head.append.bind(document.head);
  vi.spyOn(document.head, "append").mockImplementation((...nodes) => {
    const script = nodes[0];
    if (!(script instanceof HTMLScriptElement)) return append(...nodes);
    scripts.push(script.src);
    const how = loads.shift() ?? "ok";
    queueMicrotask(() => { if (how === "ok") { (window as { Stripe?: unknown }).Stripe = stripe.open; script.onload?.(new Event("load")); } else script.onerror?.(new Event("error")); });
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); delete (window as { Stripe?: unknown }).Stripe; vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const answers = (list: Answer[]) => vi.fn(async (_cardId?: string) => { const next = list.length > 1 ? list.shift()! : list[0]; if (next instanceof Error) throw next; return next; });
async function open(resume: Answer[], pay: Answer[] = [state("PAID")]) {
  const api = { resume: answers(resume), pay: answers(pay) }, onPaid = vi.fn();
  await act(async () => { root.render(<CardPayment bill={BILL} seller="Maya Sample" publishableKey="pk_test_1" api={api} onPaid={onPaid} />); });
  await settle();
  return { api, onPaid };
}
const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const button = () => host.querySelector("button");
const press = async () => { await act(async () => { button()!.click(); }); await settle(); };
const said = () => host.querySelector('[role="alert"]')?.textContent ?? "";
const page = () => host.textContent ?? "";

it("shows the price, the tax and the total, and says there will be two charges", async () => {
  await open([state("CARD")]);
  expect([...host.querySelectorAll("dl > div")].map(line => line.textContent)).toEqual(["License$29", "VAT 19% · Germany$5.51", "Total$34.51"]);
  expect(page()).toContain("$29 to Maya Sample for the license and $5.51 to BeatGaler for the VAT");
  expect(button()!.textContent).toBe("Pay $34.51");
  expect(stripe.options).toMatchObject({ amount: 3451, currency: "usd", allowedPaymentMethodTypes: ["card"] });
});

it("loads Stripe from its own address only when a card is needed, once", async () => {
  const { onPaid } = await open([state("PAID")]);
  expect([scripts, onPaid.mock.calls.length]).toEqual([[], 1]);
  act(() => root.unmount());
  root = createRoot(host);
  await open([state("CARD")]);
  expect(scripts).toEqual(["https://js.stripe.com/endive/stripe.js"]);
});

it("one card, one press: a second press while it is paying sends nothing more", async () => {
  const { api, onPaid } = await open([state("CARD"), state("PAID")], [state("WAITING")]);
  await act(async () => { button()!.click(); button()!.click(); });
  await settle();
  expect(button()!.disabled).toBe(true);
  await press();
  await settle(2_000);
  expect([api.pay.mock.calls, onPaid.mock.calls.length, stripe.mounted]).toEqual([[["pm_1"]], 1, 0]);
});

it("the bank confirms the license in the producer's account and the tax in ours, one after the other", async () => {
  const { onPaid } = await open([state("CARD"), bankAsks("pi_tax_secret", null), state("PAID")], [bankAsks("pi_license_secret", "acct_1Seller")]);
  await press();
  expect(stripe.next.mock.calls.map(([input]) => input.clientSecret)).toEqual(["pi_license_secret", "pi_tax_secret"]);
  expect(stripe.opened).toEqual([["pk_test_1", undefined], ["pk_test_1", { stripeAccount: "acct_1Seller" }], ["pk_test_1", undefined]]);
  expect(onPaid).toHaveBeenCalledTimes(1);
});

it("the bank's window closed without an answer: it does not open again by itself, a button does it", async () => {
  const asks = bankAsks("pi_license_secret", "acct_1Seller");
  const { onPaid } = await open([asks, asks, asks, state("PAID")]);
  expect(stripe.next).toHaveBeenCalledTimes(1);
  expect(said()).toBe("Your bank wants to confirm it's you. You haven't been charged yet.");
  await press();
  expect([stripe.next.mock.calls.length, onPaid.mock.calls.length]).toEqual([2, 1]);
});

it("a card that does not work says why and leaves the form there to try another", async () => {
  await open([state("CARD")], [state("CARD", "CARD_COUNTRY"), state("CARD", "CARD_DECLINED"), state("CLOSED", "EXPIRED")]);
  await press();
  expect(said()).toBe("Use a card issued in Germany. You weren't charged. If you live in another country, start again and choose it.");
  expect(stripe.mounted).toBe(1);
  await press();
  expect(said()).toMatch(/^Your bank declined the payment/);
  await press();
  expect([button(), page()]).toEqual([null, "The payment didn't go through. You weren't charged. Try again."]);
});

it("an unfinished card is not sent", async () => {
  stripe.submitError = { type: "validation_error", message: "Your card number is incomplete." };
  const { api } = await open([state("CARD")]);
  await press();
  expect([api.pay.mock.calls.length, said(), button()!.disabled]).toEqual([0, "", false]);
});

it("a lost answer is asked about, never paid again; with no connection it says so and lets the buyer check", async () => {
  const lost = new TypeError("Failed to fetch");
  const { api, onPaid } = await open([state("CARD"), lost, state("WAITING"), lost, lost, lost, lost, lost, state("PAID")], [lost]);
  await press();
  await settle(60_000);
  expect(said()).toMatch(/^We lost the connection/);
  await press();
  expect([api.pay.mock.calls.length, onPaid.mock.calls.length]).toEqual([1, 1]);
});

it("when it takes long it says the page can be closed; too many tries, that it has to wait; an order that is gone, that it ended", async () => {
  await open([state("CARD"), state("WAITING")], [new ShareApiError(429, "RATE_LIMITED", null, {}), state("WAITING")]);
  await press();
  expect(said()).toBe("Too many tries. Wait a minute and try again.");
  await press();
  await settle(10_000);
  expect(page()).not.toContain("longer than usual");
  await settle(40_000);
  expect(page()).toContain("It's taking longer than usual. You can close this page");
  act(() => root.unmount());
  root = createRoot(host);
  await open([new ShareApiError(404, "NOT_FOUND", null, {})]);
  expect(page()).toBe("This payment isn't open any more.");
});

it("without Stripe's form (no connection, an ad blocker) it says so and loads it again", async () => {
  loads = ["fails", "ok"];
  await open([state("CARD")]);
  expect(said()).toMatch(/^The card form didn't load/);
  await press();
  expect([scripts.length, stripe.mounted, button()!.textContent]).toEqual([2, 1, "Pay $34.51"]);
});
