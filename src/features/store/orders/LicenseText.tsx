// The contract on screen, before paying and after: always the text the server sends, and its own file to keep.
import { useRef } from "react";
import { MarkdownText } from "../../../components/MarkdownText";
import { Button } from "../../../design-system/components";
import { saveBlobWithBrowser } from "../../../lib/saveBlob";
import "./license.css";

/** `saveAs`: the name of the file it can be kept as (a page that opens anywhere, on its own); without it, only reading. */
export function LicenseText({ text, saveAs }: { text: string; saveAs?: string }) {
  const body = useRef<HTMLDivElement>(null);
  function save() {
    if (!body.current || !saveAs) return;
    const page = document.implementation.createHTMLDocument(saveAs);
    page.head.insertAdjacentHTML("afterbegin", '<meta charset="utf-8"><meta name="viewport" content="width=device-width">');
    const style = page.createElement("style");
    style.textContent = "body{font:15px/1.55 system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 20px;color:#16161a}td{padding:4px 16px 4px 0;vertical-align:top}";
    page.head.append(style);
    page.body.append(page.importNode(body.current, true));
    saveBlobWithBrowser(new Blob([`<!doctype html>${page.documentElement.outerHTML}`], { type: "text/html" }), `${saveAs}.html`);
  }
  return <>
    <div className="bgb-license" ref={body} tabIndex={0} role="document"><MarkdownText text={text} titles={3} /></div>
    {saveAs && <Button icon="download" onClick={save}>Save my copy</Button>}
  </>;
}
