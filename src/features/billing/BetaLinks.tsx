// The owner's row in Settings → Account (owner, 23-dic): «Create beta link» makes a personal link, good for one account,
// and copies it; the list says which ones were used and by whom. Settings mounts it only for the account whose plan says `beta_links`.
import { useEffect, useState } from "react";
import { createBeatGalerBetaLink, listBeatGalerBetaLinks } from "../auth/accountApi";
import type { BeatGalerBetaLink } from "../auth/accountTypes";
import { Button, Row } from "../../design-system/components";
import { betaAddress } from "./betaLink";

export function BetaLinks() {
  const [links, setLinks] = useState<BeatGalerBetaLink[] | null>(null);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState("");
  useEffect(() => {
    let mounted = true;
    void listBeatGalerBetaLinks().then((list) => { if (mounted) setLinks(list); }, () => {});
    return () => { mounted = false; };
  }, []);
  if (!links) return null;
  const copy = (code: string) => {
    const done = () => setStatus(`Copied ${betaAddress(code)}`);
    void (navigator.clipboard?.writeText(`https://${betaAddress(code)}`) ?? Promise.reject()).then(done, () => setStatus(`Copy it by hand: ${betaAddress(code)}`));
  };
  const create = async () => {
    try {
      const link = await createBeatGalerBetaLink();
      setLinks((list) => [link, ...(list ?? [])]);
      copy(link.code);
    } catch { setStatus("The link could not be created."); }
  };
  const used = links.filter((link) => link.used).length;
  return <>
    <Row hover={false} title="Beta links" note={status || `${used} of ${links.length} used`}
      end={<>{links.length > 0 && <Button size={36} aria-expanded={open} onClick={() => setOpen((value) => !value)}>{open ? "Hide" : "Show"}</Button>}<Button size={36} onClick={() => void create()}>Create beta link</Button></>} />
    {open && links.map((link) => <Row key={link.code} hover={false} title={betaAddress(link.code)}
      note={link.used ? `Used by ${link.used_by ?? "a deleted account"}` : "Not used"}
      end={!link.used && <Button size={36} onClick={() => copy(link.code)}>Copy</Button>} />)}
  </>;
}
