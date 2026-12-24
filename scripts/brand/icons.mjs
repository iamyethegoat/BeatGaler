// The logo's files, all from scripts/brand/logo.svg: to change the logo, replace that file and run this again.
//   node scripts/brand/icons.mjs [chrome's path]
// Writes public/favicon.ico, public/apple-touch-icon.png and public/icons/* (index.html, share.html and public/manifest.json name
// them). The installed Chrome draws them: no dependencies.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(here, "..", "..", "public");
const chrome = process.argv[2] || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PAGE = "#0b0b0c"; // --bg-page of the dark theme

const source = readFileSync(path.join(here, "logo.svg"), "utf8");
const [x, y, w, h] = /viewBox="([^"]+)"/.exec(source)[1].split(/[\s,]+/).map(Number);
const drawing = source.replace(/^[\s\S]*?<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "");
// The logo's purple is lost on a dark tab bar, and its colour is not ours to change: a white edge keeps it readable there and
// disappears on a light one. One drawing for every browser, also those that take the PNG or the ICO.
const EDGE = Math.max(w, h) / 24;
const box = Math.max(w, h) + 2 * EDGE;
/** The logo in a square; `margin`: the part of the side left empty on each side. */
const icon = ({ background, margin = 0 } = {}) => {
  const side = box / (1 - 2 * margin), left = x + w / 2 - side / 2, top = y + h / 2 - side / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${[left, top, side, side].map((n) => +n.toFixed(2)).join(" ")}">` +
    (background ? `<rect x="${left}" y="${top}" width="${side}" height="${side}" fill="${background}"/>` : "") +
    `<g stroke="#fff" stroke-width="${2 * EDGE}" stroke-linejoin="round" paint-order="stroke">${drawing}</g></svg>`;
};

const favicon = icon();
const app = icon({ background: PAGE, margin: 0.16 });
const images = [
  ...[16, 32, 48, 96].map((size) => ({ name: String(size), size, svg: favicon })),
  { name: "apple-touch-icon.png", size: 180, svg: app },
  { name: "icons/icon-192.png", size: 192, svg: app },
  { name: "icons/icon-512.png", size: 512, svg: app },
  // Android cuts a maskable icon to its own shape: only the middle 80 % is safe.
  { name: "icons/icon-maskable-512.png", size: 512, svg: icon({ background: PAGE, margin: 0.22 }) },
  { name: "icons/share.png", size: 1200, height: 630, svg: favicon, title: "BeatGaler" },
];

const draw = async (images, page) => {
  const drawn = {};
  for (const { name, size, height = size, svg, title } of images) {
    const picture = new Image(size, size);
    picture.src = "data:image/svg+xml," + encodeURIComponent(svg);
    await picture.decode();
    const canvas = Object.assign(document.createElement("canvas"), { width: size, height });
    const pen = canvas.getContext("2d", { alpha: !title });
    if (title) {
      const logo = 230, gap = 44;
      pen.fillStyle = page; pen.fillRect(0, 0, size, height);
      pen.font = '600 112px "Segoe UI", "Helvetica Neue", Arial, sans-serif';
      pen.fillStyle = "rgba(255, 255, 255, .96)"; pen.textBaseline = "middle";
      const left = (size - logo - gap - pen.measureText(title).width) / 2;
      pen.drawImage(picture, left, (height - logo) / 2, logo, logo);
      pen.fillText(title, left + logo + gap, height / 2);
    } else pen.drawImage(picture, 0, 0, size, size);
    drawn[name] = canvas.toDataURL("image/png").split(",")[1];
  }
  document.body.textContent = JSON.stringify(drawn);
};

const temp = mkdtempSync(path.join(os.tmpdir(), "beatgaler-icons-"));
let drawn;
try {
  const page = path.join(temp, "page.html");
  writeFileSync(page, `<!doctype html><meta charset="utf-8"><body><script>(${draw})(${JSON.stringify(images).replaceAll("<", "\\u003c")}, ${JSON.stringify(PAGE)})</script>`);
  const dom = execFileSync(chrome, ["--headless=new", "--disable-gpu", "--no-first-run", `--user-data-dir=${path.join(temp, "profile")}`, "--virtual-time-budget=10000", "--dump-dom", pathToFileURL(page).href],
    { encoding: "utf8", maxBuffer: 1 << 26, stdio: ["ignore", "pipe", "ignore"] });
  drawn = JSON.parse(/<body>(\{.*\})<\/body>/s.exec(dom)[1]);
} finally { rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }

const png = (name) => Buffer.from(drawn[name], "base64");
/** An ICO that holds the PNGs as they are. */
const ico = (sizes) => {
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(1, 2); head.writeUInt16LE(sizes.length, 4);
  let offset = head.length;
  sizes.forEach((size, i) => {
    const at = 6 + 16 * i, bytes = png(String(size)).length;
    head.writeUInt8(size, at); head.writeUInt8(size, at + 1); head.writeUInt16LE(1, at + 4); head.writeUInt16LE(32, at + 6);
    head.writeUInt32LE(bytes, at + 8); head.writeUInt32LE(offset, at + 12);
    offset += bytes;
  });
  return Buffer.concat([head, ...sizes.map((size) => png(String(size)))]);
};

mkdirSync(path.join(out, "icons"), { recursive: true });
writeFileSync(path.join(out, "icons", "favicon.svg"), `${favicon}\n`);
writeFileSync(path.join(out, "icons", "favicon-96.png"), png("96"));
writeFileSync(path.join(out, "favicon.ico"), ico([16, 32, 48]));
for (const { name } of images) if (name.endsWith(".png")) writeFileSync(path.join(out, name), png(name));
