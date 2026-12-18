import { CatalogApiError } from "../../library/catalog/catalogHttp";
import { actionKeys, socialErrorText, type SocialApi, type UserCard } from "../socialApi";

export interface SendBody { beatIds: string[]; toUserIds: string[]; allowDownload: boolean }
export type Send = (body: SendBody, key: string) => Promise<unknown>;

export async function loadFriends(api: Pick<SocialApi, "friends">, signal: AbortSignal) {
  const friends = new Map<string, UserCard>();
  let after: string | undefined;
  do {
    const page = await api.friends(after, signal);
    for (const { user } of page.items) if (user) friends.set(user.userId, user);
    after = page.next ?? undefined;
  } while (after && !signal.aborted);
  return [...friends.values()];
}

export function sender(send: Send) {
  const keys = actionKeys();
  return async (body: SendBody) => {
    const action = JSON.stringify(body);
    await send(body, keys.key(action));
    keys.done(action);
  };
}

export function sendError(error: unknown) {
  if (error instanceof CatalogApiError) switch (error.code) {
    case "NOT_FRIENDS": return "You can only send beats to current friends. Check your selection.";
    case "COPY_NOT_SHAREABLE": return "You can’t send a saved copy.";
    case "IDEMPOTENCY_MISMATCH": return "The selection changed. Close this window and start again.";
    case "RATE_LIMITED": return "You’ve reached the daily limit of 50 sends. Try again later.";
    case "NOT_FOUND": return "A beat is no longer available.";
  }
  return socialErrorText(error);
}
