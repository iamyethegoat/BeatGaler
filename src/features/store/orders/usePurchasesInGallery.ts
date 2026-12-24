// La Gallery y las compras de esta cuenta: trae a la biblioteca lo pagado que falte y abre la compra que se pide desde el Inbox.
import { useEffect, useRef } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { Beat } from "../../../types";
import { successNotice, type Notice } from "../../../lib/notice";
import { beatFromCatalogDetail, type CatalogMutations } from "../../library/catalog/catalogMutations";
import { hasAccountPurchases } from "../buy/startedPurchase";
import { purchases, type PurchasesApi } from "./purchases";

const OPEN = "beatgaler:purchase-open";
/** «Open» en el aviso de una compra (Inbox): la Gallery lo recibe con usePurchasesInGallery. */
export const openPurchase = (orderId: string) => { window.dispatchEvent(new CustomEvent<string>(OPEN, { detail: orderId })); };

export function usePurchasesInGallery(ports: {
  /** Null where there is no store: nothing is asked. */ api: PurchasesApi | null; mutations: Pick<CatalogMutations, "getBeat">;
  setDrawer: Dispatch<SetStateAction<{ beat: Beat; mode: "detail" | "edit" } | null>>; refresh: () => void; notify: (notice: Notice | null) => void;
}): void {
  const latest = useRef(ports);
  latest.current = ports;
  const { api } = ports;
  useEffect(() => {
    if (!api) return;
    purchases.open(api);
    if (hasAccountPurchases()) void purchases.bring().then(arrived => {
      if (!arrived.length) return;
      latest.current.refresh();
      latest.current.notify(successNotice(arrived.length === 1 ? `“${arrived[0].beatName}” is in your Gallery` : `${arrived.length} purchases are in your Gallery`));
    });
    const open = (event: Event) => {
      void purchases.beatOf((event as CustomEvent<string>).detail).then(async beatId => {
        if (!beatId) return;
        latest.current.refresh();
        latest.current.setDrawer({ beat: beatFromCatalogDetail(await latest.current.mutations.getBeat(beatId), null, true), mode: "detail" });
      }).catch(() => {});
    };
    window.addEventListener(OPEN, open);
    return () => { window.removeEventListener(OPEN, open); purchases.open(null); };
  }, [api]);
}
