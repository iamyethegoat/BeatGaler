"use strict";
// `telegram` carga htmlparser2 al arrancar y cloud-server/package.json le pone una versión corregida que es solo ESM.
// Aquí se ve que `require` la abre en este Node (≥ 22.12) y que `telegram` sigue entendiéndola.
const assert = require("node:assert/strict");
const { HTMLParser } = require("telegram/extensions/html");

const [text, entities] = HTMLParser.parse('Hola <b>beat</b> <a href="https://beatgaler.com/">web</a>');
assert.equal(text, "Hola beat web");
assert.deepEqual(entities.map(({ className, offset, length }) => [className, offset, length]), [
  ["MessageEntityBold", 5, 4], ["MessageEntityTextUrl", 10, 3],
]);
console.log("telegram-html-parser: ok");
