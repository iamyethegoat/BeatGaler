// Stripe.js, only for whoever is about to write a card. Stripe asks for it to come from its own address, every time and unmodified: it is not
// in our bundle, and the page loads it when the card form shows up. Only what the form uses is described here.
interface StripeProblem { type?: string; message?: string }
interface StripeElement { mount(host: HTMLElement): void; destroy(): void; on(event: "ready" | "loaderror", then: () => void): void }
export interface StripeElements { create(type: "payment", options: Record<string, unknown>): StripeElement; submit(): Promise<{ error?: StripeProblem }> }
export interface Stripe {
  elements(options: Record<string, unknown>): StripeElements;
  createPaymentMethod(input: { elements: StripeElements }): Promise<{ paymentMethod?: { id: string }; error?: StripeProblem }>;
  handleNextAction(input: { clientSecret: string }): Promise<{ error?: StripeProblem }>;
}
/** `stripeAccount`: a payment in a producer's account; without it, one of the platform. */
export type OpenStripe = (publishableKey: string, options?: { stripeAccount: string }) => Stripe;

const SRC = "https://js.stripe.com/endive/stripe.js"; // goes with STRIPE_VERSION of cloud-server/store/stripe.js
let loading: Promise<OpenStripe> | null = null;

export function loadStripe(): Promise<OpenStripe> {
  return loading ??= new Promise<OpenStripe>((resolve, reject) => {
    const script = document.createElement("script");
    const failed = () => { loading = null; script.remove(); reject(new Error("Stripe.js did not load")); }; // asking again tries again
    script.src = SRC;
    script.onerror = failed;
    script.onload = () => { const open = (window as { Stripe?: OpenStripe }).Stripe; if (open) resolve(open); else failed(); };
    document.head.append(script);
  });
}
