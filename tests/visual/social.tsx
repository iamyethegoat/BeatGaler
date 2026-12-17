/** Visual QA only (excluded from the production build): the Gallery fixture with friends on, answered by an in-page double of
 * /social/v1 (shapes of cloud-server/social/api-manifest.json). `?open=inbox|people|person` opens that screen.
 * No accounts, Cloud calls or user data. Pictures are the first-letter circles until the Ola 4 brings profile pictures.
 */
import { socialView } from "../../src/features/social/socialView";

const at = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const card = (handle: string) => ({ userId: `u-${handle}`, handle, displayName: handle, avatar: null });
const notices = [
  { seq: 9, kind: "FRIEND_REQUEST", actor: card("mika"), count: 1, unread: true, createdAt: at(0.2), updatedAt: at(0.2), subject: { requestId: "r-1" }, actions: ["ACCEPT", "DECLINE"] },
  { seq: 8, kind: "FRIEND_REQUEST", actor: card("vero"), count: 1, unread: true, createdAt: at(5), updatedAt: at(5), subject: { requestId: "r-2" }, actions: ["ACCEPT", "DECLINE"] },
  { seq: 7, kind: "FRIEND_ACCEPTED", actor: card("okto"), count: 1, unread: false, createdAt: at(50), updatedAt: at(50), subject: {}, actions: [] },
  { seq: 6, kind: "PACK_ACTIVITY", actor: null, count: 6, unread: false, createdAt: at(74), updatedAt: at(74), subject: { doorId: "d", packName: "Dark pack", opens: 6, downloads: 4, actors: [card("nine")] }, actions: [] },
  { seq: 5, kind: "COPY_SAVED", actor: null, count: 2, unread: false, createdAt: at(120), updatedAt: at(120), subject: { beatId: "b", name: "Haze", actors: [card("sol.wav"), card("lune")] }, actions: [] },
];
const names = ["soulbeats", "lucid", "saint", "darkroom", "seven", "bruhbeats", "noir", "hollow", "kairo", "sunday", "loophouse", "vanta", "nimbus", "juno", "afterhours", "melo", "mika", "sol.wav", "nine", "okto", "lune", "kaze", "vero", "tau"];
const statuses = ["Making beats", "Send loops", "Locked in", "140 BPM", "Studio time", "", "No sleep", "Soul samples"];
const people = names.map((handle, index) => ({
  user: card(handle), relationship: index % 3 === 0 ? "FRIEND" : handle === "vero" ? "OUTGOING" : "NONE",
  status: statuses[index % statuses.length] ? { text: statuses[index % statuses.length], expiresAt: at(-12) } : null, counts: { friends: 9 + index * 3 },
}));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ETag: 'W/"v1.2.2"' } });
const original = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = new URL(String(input instanceof Request ? input.url : input), window.location.href);
  const where = url.pathname.indexOf("/social/v1/");
  if (where < 0) return original(input, init);
  const route = url.pathname.slice(where + "/social/v1".length);
  const method = (init?.method ?? "GET").toUpperCase();
  if (route === "/inbox/summary") return json({ unread: 2, pendingRequests: 2, version: 1 });
  if (route === "/inbox") return json({ items: notices, next: null });
  if (route === "/people") { const filter = url.searchParams.get("filter"); return json({ items: people.filter((item) => filter !== "friends" || item.relationship === "FRIEND"), next: null }); }
  if (route.startsWith("/relationship/")) return json({ relationship: "OUTGOING", requestId: "r-3" });
  if (method === "POST" && route === "/friends/requests") return json({ requestId: "r-3", state: "PENDING", replay: false }, 201);
  if (method === "POST") return json({ state: "DONE", replay: false });
  return new Response(null, { status: 204 });
};

await import("./gallery");
const open = new URLSearchParams(window.location.search).get("open");
if (open === "people" || open === "person") socialView.go("people");
if (open === "inbox") socialView.openInbox();
if (open === "person") {
  for (let tries = 0; tries < 100; tries++) {
    const orb = document.querySelector<HTMLButtonElement>('[data-person="vero"]');
    if (orb) { orb.click(); break; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
