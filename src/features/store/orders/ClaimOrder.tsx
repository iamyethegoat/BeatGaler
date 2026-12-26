// `/save#order=<token>`: someone who bought without an account keeps the purchase in theirs. Signed in already (SavePage's gate). Opening the
// address alone changes nothing: it is saved with the button.
import { useEffect, useState } from "react";
import { ObjectLayer } from "../../../components/ObjectLayer";
import { Button, GlassObject } from "../../../design-system/components";
import { createCatalogApi } from "../../library/catalog/catalogApi";
import { createBuyerApi } from "../buyerApi";
import { storeClient, storeRefusal, type Order } from "../storeClient";

export function ClaimOrder({ token, onClose, client = storeClient, open = url => window.location.replace(url) }: {
  token: string; onClose: () => void; client?: Pick<typeof storeClient, "openOrder">; open?: (url: string) => void;
}) {
  const [order, setOrder] = useState<Order | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  useEffect(() => { client.openOrder(token).then(found => setOrder(found.order), () => setProblem("This link isn't available.")); }, [client, token]);
  async function save() {
    setBusy(true);
    setProblem("");
    try {
      const library = await createCatalogApi().resolveContext();
      if (library.status !== "ready") throw library.error;
      const { authority_era: era, authority_epoch: epoch } = library.context;
      const beatId = await createBuyerApi({ headers: () => ({ era, epoch }) }).claim(token);
      open(`/gallery#copy=${encodeURIComponent(beatId)}`);
    } catch (error) {
      setBusy(false);
      const { code } = storeRefusal(error);
      setProblem(code === "NOT_FOUND" ? "This purchase is already in another account." : code === "ORDER_NOT_AVAILABLE" ? "This purchase isn't available right now." : "Couldn't save it. Try again.");
    }
  }
  return <div data-public-page-ready="true"><ObjectLayer kind="social" onClose={onClose}>
    <GlassObject size="small" title="Save to your Gallery" onClose={onClose}>
      <p className="bgo-note" data-align="left" role="status">{problem || (order ? `“${order.beatName}” with its files and your ${order.licenseName} license.` : "Loading your purchase…")}</p>
      {order && <Button variant="primary" size={48} className="bgo-wide" disabled={busy} onClick={() => void save()}>{busy ? "Saving…" : "Save"}</Button>}
    </GlassObject>
  </ObjectLayer></div>;
}
