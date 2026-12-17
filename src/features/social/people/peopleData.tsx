// The People sphere's person and avatar, as in Studio (PEOPLE/peopleData.ts and Navigation.tsx's Avatar), filled from /social/v1/people
// instead of fixtures. Ola 4 brings pictures and beat counts; until then the avatar is the first letter (userAvatar).
import type { PersonItem } from "../socialApi";
import { userAvatar } from "../userAvatar";

export type Relationship = "friend" | "none" | "pending" | "incoming";
export type Person = { username: string; avatar: string; verified: boolean; friends: number; beats: number; joined: string; message: string; expiresAt: number; relationship: Relationship };

export function Avatar({ src, name, friend = false }: { src?: string; name: string; friend?: boolean }) { return <span className={"lab-person-avatar" + (friend ? " is-friend" : "")}>{src ? <img src={src} alt="" draggable={false} /> : <span aria-hidden="true">{name.slice(0, 1).toUpperCase()}</span>}</span>; }

const RELATIONSHIP: Partial<Record<PersonItem["relationship"], Relationship>> = { FRIEND: "friend", OUTGOING: "pending", INCOMING: "incoming" };
export const toPerson = (item: PersonItem): Person => ({
  username: item.user.handle, avatar: userAvatar(item.user), verified: false, friends: item.counts.friends, beats: item.counts.beats ?? 0, joined: "",
  message: item.status?.text ?? "", expiresAt: item.status ? Date.parse(item.status.expiresAt) || 0 : 0, relationship: RELATIONSHIP[item.relationship] ?? "none",
});
