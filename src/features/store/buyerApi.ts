// Buying with an account: the payment, my purchases and their contracts, and putting one in my library. Without an account, storeClient.
import { createStoreRequest, type StoreAccountOptions } from "./accountRequest";
import type { Checkout, CheckoutInput, OrderStatus } from "./storeClient";
import type { LicenseTier } from "./licenses";

export interface MyOrder { orderId: string; status: OrderStatus; beatName: string; tier: LicenseTier; delivered: boolean; /** My copy of the beat, once it is in my library. */ copyBeatId: string | null; orderPath: string }

export function createBuyerApi(options: StoreAccountOptions = {}) {
  const request = createStoreRequest(options);
  return Object.freeze({
    checkout: (input: CheckoutInput) => request<Checkout>("POST", "/checkout", { ...input, accept: true }),
    myOrders: () => request<{ orders: MyOrder[] }>("GET", "/orders").then((body) => body.orders),
    license: (orderId: string) => request<{ text: string }>("GET", `/orders/${encodeURIComponent(orderId)}/license`).then((body) => body.text),
    /** Puts the purchase in the open library: the id of its copy there. */
    claim: (token: string) => request<{ beatId: string }>("POST", "/orders/claim", { token }).then((body) => body.beatId),
  });
}
export type BuyerApi = ReturnType<typeof createBuyerApi>;
