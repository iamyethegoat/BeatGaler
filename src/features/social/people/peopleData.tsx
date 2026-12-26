// The People sphere's person, filled from /social/v1/people.
import type { PersonItem } from "../socialApi";

export type Person = { userId: string; username: string; line: string; number: number | null; friend: boolean; message: string; expiresAt: number };

export const toPerson = ({ user, relationship, status }: PersonItem): Person => ({
  userId: user.userId, username: user.handle, line: user.line?.trim() ?? "", number: user.number ?? null, friend: relationship === "FRIEND",
  message: status?.text ?? "", expiresAt: status ? Date.parse(status.expiresAt) || 0 : 0,
});
