// A legal text on screen (the license, the Store Terms, the Copyright Policy). It arrives as Markdown that only uses titles, paragraphs, lists,
// quotes, rules, one table of two columns, bold and links: nothing else is understood, and everything is drawn as text, never as HTML.
import { Fragment, type ReactNode } from "react";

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
const items = (lines: string[], mark: RegExp) => lines.map((line, index) => <li key={index}>{inline(line.replace(mark, ""))}</li>);

function block(source: string, titles: number): ReactNode {
  const lines = source.split("\n");
  const every = (mark: RegExp) => lines.every(line => mark.test(line));
  const title = /^(#{1,2}) (.*)$/.exec(source);
  if (title) { const Title = `h${titles + title[1].length - 1}` as "h3"; return <Title>{inline(title[2])}</Title>; }
  if (source === "---") return <hr />;
  if (every(/^- /)) return <ul>{items(lines, /^- /)}</ul>;
  if (every(/^\d+\. /)) return <ol>{items(lines, /^\d+\. /)}</ol>;
  if (every(/^>/)) return <blockquote>{lines.map((line, index) => <div key={index}>{inline(line.replace(/^> ?/, ""))}</div>)}</blockquote>;
  if (every(/^\|/)) {
    const rows = lines.map(line => line.split("|").slice(1, -1).map(cell => cell.trim())).filter(cells => cells.some(cell => cell && !/^-+$/.test(cell)));
    return <table><tbody>{rows.map((cells, index) => <tr key={index}>{cells.map((cell, column) => <td key={column}>{inline(cell)}</td>)}</tr>)}</tbody></table>;
  }
  return <p>{inline(lines.join(" "))}</p>;
}

/** `titles`: the heading level of its first titles, by where the text sits in the page. */
export function MarkdownText({ text, titles }: { text: string; titles: 1 | 2 | 3 }) {
  const blocks = text.replace(/\r\n/g, "\n").split(/\n{2,}/).map(part => part.trim()).filter(Boolean);
  return <>{blocks.map((part, index) => <Fragment key={index}>{block(part, titles)}</Fragment>)}</>;
}
