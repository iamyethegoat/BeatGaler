// The picture of a person. Profile pictures come with the Ola 4; until then (and for anyone without one) a quiet circle with the
// first letter of the name, so every row and card keeps the shape of the approved design.
import type { UserCard } from "./socialApi";

const letterAvatars = new Map<string, string>();
function letterAvatar(name: string): string {
  const letter = (Array.from(name.trim())[0] ?? "?").toUpperCase();
  let src = letterAvatars.get(letter);
  if (!src) {
    const safe = letter.replace(/[<>&"']/g, "?");
    src = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><rect width="96" height="96" fill="#333"/><text x="48" y="48" dy=".35em" text-anchor="middle" font-family="Segoe UI, system-ui, sans-serif" font-size="40" font-weight="600" fill="#ddd">${safe}</text></svg>`)}`;
    letterAvatars.set(letter, src);
  }
  return src;
}

export const userAvatar = (user: UserCard): string => user.avatar?.url || letterAvatar(user.displayName || user.handle);
