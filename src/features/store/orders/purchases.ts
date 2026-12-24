// Mis compras dentro de la Gallery: qué copias son compradas (y con qué licencia) y las compras pagadas que aún no están en la biblioteca.
// La Gallery la abre con el cliente de la cuenta solo donde hay tienda; sin él no se pregunta nada. Se pregunta una vez por visita, y solo si
// hace falta: hay una copia en pantalla, en este navegador se compró con la cuenta puesta, o se abre el aviso de una compra.
import { useEffect, useSyncExternalStore } from "react";
import type { BuyerApi, MyOrder } from "../buyerApi";
import { orderToken } from "../storeClient";

export type PurchasesApi = Pick<BuyerApi, "myOrders" | "claim" | "license">;
const licensed = (order: MyOrder) => order.status === "PAID" || order.status === "DISPUTED";
const claimable = (order: MyOrder) => order.status === "PAID" && order.delivered && !order.copyBeatId;

export function createPurchases() {
  let api: PurchasesApi | null = null;
  let orders: MyOrder[] = [];
  let asked: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: MyOrder[]) => { orders = next; for (const listener of listeners) listener(); };
  function look(again = false): Promise<void> {
    const from = api;
    if (!from) return Promise.resolve();
    if (asked && !again) return asked;
    asked = from.myOrders().then(found => { if (api === from && found.length) publish(found); }, () => { if (api === from) asked = null; });
    return asked;
  }
  async function claim(order: MyOrder): Promise<string | null> {
    const from = api;
    const token = orderToken(order.orderPath);
    if (order.copyBeatId || !token || !from) return order.copyBeatId;
    const beatId = await from.claim(token);
    if (api !== from) return null; // otra cuenta u otra época: esa biblioteca ya no está abierta
    publish(orders.map(item => (item.orderId === order.orderId ? { ...item, copyBeatId: beatId } : item)));
    return beatId;
  }
  return {
    /** El cliente de la cuenta abierta; null al cerrarla o sin tienda. */
    open(next: PurchasesApi | null) { api = next; asked = null; publish([]); },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    isOpen: () => api !== null,
    look,
    /** La compra de esta copia, si es comprada y su licencia sigue en pie. */
    of: (beatId: string) => orders.find(order => order.copyBeatId === beatId && licensed(order)),
    /** El contrato firmado de una compra. */
    license: (orderId: string) => (api ? api.license(orderId) : Promise.reject(new Error("the store is closed"))),
    /** Trae a la biblioteca lo pagado que falte; devuelve lo que llegó. Lo que falle se intenta en la próxima visita. */
    async bring(): Promise<MyOrder[]> {
      await look();
      const arrived: MyOrder[] = [];
      for (const order of orders.filter(claimable)) if (await claim(order).catch(() => null)) arrived.push(order);
      return arrived;
    },
    /** El beat de un pedido, traído a la biblioteca si aún no estaba; null si no se puede. */
    async beatOf(orderId: string): Promise<string | null> {
      await look(true);
      const order = orders.find(item => item.orderId === orderId);
      return order && (order.copyBeatId || claimable(order)) ? claim(order).catch(() => null) : null;
    },
  };
}
export const purchases = createPurchases();

/** La licencia con la que se compró esta copia. `copy`: solo una copia puede ser comprada; con cualquier otro beat no se pregunta nada. */
export function usePurchase(beatId: string, copy: boolean): MyOrder | undefined {
  const open = useSyncExternalStore(purchases.subscribe, purchases.isOpen);
  useEffect(() => { if (copy && open) void purchases.look(); }, [copy, open]);
  return useSyncExternalStore(purchases.subscribe, () => (copy ? purchases.of(beatId) : undefined));
}
