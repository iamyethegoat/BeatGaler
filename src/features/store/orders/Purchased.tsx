// A bought beat in the Gallery: «Licensed» on its card and, in its window, the license, the contract and every file it came with.
import { useState } from "react";
import { OverLayer } from "../../../components/ObjectLayer";
import { Button, GlassObject } from "../../../design-system/components";
import { storeClient, type MyOrder } from "../storeClient";
import { LicenseText } from "./LicenseText";
import { usePurchase } from "./purchases";
import "./purchased.css";

const nameOf = ({ tier }: MyOrder) => `${tier[0]}${tier.slice(1).toLowerCase()} license`;

export function LicensedMark({ beat }: { beat: { id: string; copy?: unknown } }) {
  const order = usePurchase(beat.id, Boolean(beat.copy));
  return order ? <span className="bgb-licensed" title={nameOf(order)}>Licensed</span> : null;
}

export function PurchasedLicense({ beatId }: { beatId: string }) {
  const order = usePurchase(beatId, true);
  const [license, setLicense] = useState<{ text?: string; failed?: true } | null>(null);
  if (!order) return null;
  function read() {
    setLicense({});
    storeClient.license(order!.orderId).then(({ text }) => setLicense(open => open && { text }), () => setLicense(open => open && { failed: true }));
  }
  const close = () => setLicense(null);
  return <div className="bgb-owned">
    <span className="bgb-licensed">Licensed</span><b>{nameOf(order)}</b>
    <Button size={36} onClick={read}>Contract</Button>
    <a className="bg-btn" data-size="36" href={order.orderPath} target="_blank" rel="noopener noreferrer">All files</a>
    {license && <OverLayer onClose={close}><GlassObject size="medium" title={nameOf(order)} onClose={close}>
      <div className="bgb-contract">{license.text ? <LicenseText text={license.text} saveAs={`${order.beatName} - ${nameOf(order)}`} />
        : license.failed ? <><p role="alert">Couldn't load the contract.</p><Button onClick={read}>Try again</Button></> : <p role="status">Loading the contract…</p>}</div>
    </GlassObject></OverLayer>}
  </div>;
}
