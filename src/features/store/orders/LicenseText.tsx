// The contract on screen, before paying and after. It arrives as Markdown (cloud-server/store/license-v1.en.md) that only uses titles, paragraphs,
// lists, one table of two columns, bold and links: nothing else is understood, and everything is drawn as text, never as HTML.
import { Fragment, useRef, type ReactNode } from "react";
import { Button } from "../../../design-system/components";
import { saveBlobWithBrowser } from "../../../lib/saveBlob";
import "./license.css";

const INLINE = /\*\*(.+?)\*\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+|\/[\w/-]*)\)/g;
function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const match of text.matchAll(INLINE)) {
    out.push(text.slice(at, match.index));
    out.push(match[1] ? <b key={match.index}>{match[1]}</b> : <a key={match.index} href={match[3]} target="_blank" rel="noopener noreferrer">{match[2]}</a>);
    at = match.index + match[0].length;
  }
  return [...out, text.slice(at)];
}

function block(source: string): ReactNode {
  const lines = source.split("\n");
  const title = /^(#{1,2}) (.*)$/.exec(source);
  if (title) return title[1].length === 1 ? <h3>{inline(title[2])}</h3> : <h4>{inline(title[2])}</h4>;
  if (lines.every(line => line.startsWith("- "))) return <ul>{lines.map((line, index) => <li key={index}>{inline(line.slice(2))}</li>)}</ul>;
  if (lines.every(line => line.startsWith("|"))) {
    const rows = lines.map(line => line.split("|").slice(1, -1).map(cell => cell.trim())).filter(cells => cells.some(cell => cell && !/^-+$/.test(cell)));
    return <table><tbody>{rows.map((cells, index) => <tr key={index}>{cells.map((cell, column) => <td key={column}>{inline(cell)}</td>)}</tr>)}</tbody></table>;
  }
  return <p>{inline(lines.join(" "))}</p>;
}

/** `saveAs`: the name of the file it can be kept as (a page that opens anywhere, on its own); without it, only reading. */
export function LicenseText({ text, saveAs }: { text: string; saveAs?: string }) {
  const body = useRef<HTMLDivElement>(null);
  const blocks = text.replace(/\r\n/g, "\n").split(/\n{2,}/).map(part => part.trim()).filter(Boolean);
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
    <div className="bgb-license" ref={body} tabIndex={0} role="document">{blocks.map((part, index) => <Fragment key={index}>{block(part)}</Fragment>)}</div>
    {saveAs && <Button icon="download" onClick={save}>Save my copy</Button>}
  </>;
}
