// Where the signed-in page is (the Gallery or People) and whether the Inbox is open. One small store, so the header's menus,
// the People button "Requests" and the page that draws them agree without passing callbacks through the Gallery.
import { useSyncExternalStore } from "react";
import { inboxSummary } from "./inboxSummary";

export interface SocialView { readonly place: "gallery" | "people"; readonly inbox: boolean }

let view: SocialView = Object.freeze({ place: "gallery", inbox: false });
const listeners = new Set<() => void>();
const set = (next: Partial<SocialView>) => {
  view = Object.freeze({ ...view, ...next });
  inboxSummary().setInboxOpen(view.inbox);
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const get = () => view;

export const socialView = Object.freeze({
  get,
  subscribe,
  go: (place: SocialView["place"]) => { if (place !== view.place) set({ place }); },
  openInbox: () => { if (!view.inbox) set({ inbox: true }); },
  closeInbox: () => { if (view.inbox) set({ inbox: false }); },
});

export const useSocialView = (): SocialView => useSyncExternalStore(subscribe, get, get);
