'use strict';

const { createHash } = require('node:crypto');
const { FLOW_ID } = require('./oauth-flow-primitives');

// The page where the provider's window or tab ends, with the look of the Web's entry and nothing to load. The headers every
// answer carries allow nothing; this one also allows its own style, by hash.
const RESULT_STYLE = `:root{color-scheme:dark}
body{box-sizing:border-box;min-height:100vh;min-height:100svh;margin:0;padding:24px;display:grid;place-content:center;\
justify-items:center;text-align:center;background:#0b0b0b;color:rgba(255,255,255,.72);\
font:14px/1.5 "SF Pro Text","Segoe UI Variable Text","Segoe UI","Helvetica Neue",system-ui,sans-serif}
h2{margin:0;font-size:28px;font-weight:600;letter-spacing:-.02em;line-height:1.2;color:rgba(255,255,255,.96)}
p{max-width:300px;margin:10px 0 0}
a{margin-top:26px;padding:0 26px;border-radius:999px;background:#ececec;color:#101010;font-weight:600;line-height:48px;text-decoration:none}
a:hover{background:#fff}
a:focus-visible{outline:2px solid #fff;outline-offset:3px}`;
const STYLE_HASH = createHash('sha256').update(RESULT_STYLE).digest('base64');
const RESULT_POLICY = `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; frame-ancestors 'none'; base-uri 'none'`;

function sendResult(res, status, title, text, link) {
  res.set('Content-Security-Policy', RESULT_POLICY);
  const next = link ? `<a rel="noreferrer" href="${link}">Continue to BeatGaler</a>` : '';
  return res.status(status).type('html').send('<!DOCTYPE html><html lang="en"><head>' +
    `<meta name="viewport" content="width=device-width"><title>${title}</title><style>${RESULT_STYLE}</style></head>` +
    `<body><h2>${title}</h2><p>${text}</p>${next}</body></html>`);
}

const sendExpired = (res, link) => sendResult(res, 400, 'This sign-in expired', 'Return to BeatGaler and try again.', link);

// Which attempt the Web asks about when the link is opened, in this tab or in another one. The id opens nothing without the
// flow's HttpOnly cookie, and what follows # is never sent. The secret half of the state stays out.
const loginLink = flowId => (FLOW_ID.test(flowId) ? `/login#signin=${flowId}` : '/login');

module.exports = { loginLink, sendExpired, sendResult };
