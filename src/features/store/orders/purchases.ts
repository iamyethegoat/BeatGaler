// Mis compras dentro de la Gallery: qué copias son compradas (y con qué licencia) y las compras pagadas que aún no están en la biblioteca.
// Se pregunta una sola vez por visita, y solo si hace falta: hay una copia en pantalla, en este navegador se compró con la cuenta puesta, o se
// abre el aviso de una compra. Con la tienda apagada la respuesta es 404 y no se vuelve a preguntar.
import { useEffect, useSyncExternalStore } from "react";
import { isStoreNotFound, orderToken, storeClient, type MyOrder, type StoreClient } from "../storeClient";

type Era = { era: string; epoch: string };
const licensed = (order: MyOrder) => order.status === "PAID" || order.status === "DISPUTED";
const claimable = (order: MyOrder) => order.status === "PAID" && order.delivered && !order.copyBeatId;

export function createPurchases(client: Pick<StoreClient, "myOrders" | "claim">) {
  let orders: MyOrder[] = [];
  let asked: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: MyOrder[]) => { orders = next; for (const listener of listeners) listener(); };
  function look(again = false): Promise<void> {
    if (asked && !again) return asked;
    asked = client.myOrders().then(found => { if (found.orders.length) publish(found.orders); },
      (error: unknown) => { if (!isStoreNotFound(error)) asked = null; });
    return asked;
  }
  async function claim(order: MyOrder, era: Era): Promise<string | null> {
    const token = orderToken(order.orderPath);
    if (order.copyBeatId || !token) return order.copyBeatId;
    const { beatId } = await client.claim(token, era);
    publish(orders.map(item => (item.orderId === order.orderId ? { ...item, copyBeatId: beatId } : item)));
    return beatId;
  }
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    look,
    /** La compra de esta copia, si es comprada y su licencia sigue en pie. */
    of: (beatId: string) => orders.find(order => order.copyBeatId === beatId && licensed(order)),
    /** Trae a la biblioteca lo pagado que falte; devuelve lo que llegó. Lo que falle se intenta en la próxima visita. */
    async bring(era: Era): Promise<MyOrder[]> {
      await look();
      const arrived: MyOrder[] = [];
      for (const order of orders.filter(claimable)) if (await claim(order, era).catch(() => null)) arrived.push(order);
      return arrived;
    },
    /** El beat de un pedido, traído a la biblioteca si aún no estaba; null si no se puede. */
    async beatOf(orderId: string, era: Era): Promise<string | null> {
      await look(true);
      const order = orders.find(item => item.orderId === orderId);
      return order && (order.copyBeatId || claimable(order)) ? claim(order, era).catch(() => null) : null;
    },
  };
}
export const purchases = createPurchases(storeClient);

/** La licencia con la que se compró esta copia. `copy`: solo una copia puede ser comprada; con cualquier otro beat no se pregunta nada. */
export function usePurchase(beatId: string, copy: boolean): MyOrder | undefined {
  useEffect(() => { if (copy) void purchases.look(); }, [copy]);
  return useSyncExternalStore(purchases.subscribe, () => (copy ? purchases.of(beatId) : undefined));
}
