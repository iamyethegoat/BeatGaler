// Ola 6 · the owner's face on what a friend shares with me (a shared beat's card, a shared folder's card and head). The one place that
// draws it: their profile picture once the server serves one (`avatar`; profile photos are still «Coming soon», so none does yet), else
// the initial disc. Ola 8's silhouette avatar will be drawn here too.
import { userAvatar } from "./userAvatar";
import { ProfileLook } from "../looks/ProfileLook";
import { useOwnerLook } from "../looks/ownerLooks";

export interface OwnerCard { userId: string; handle: string; displayName: string; avatar?: string | null }

/** The image of the owner's face. */
const ownerAvatar = (owner: OwnerCard): string => owner.avatar || userAvatar(owner);

/** The owner's face, named for screen readers and on hover («Shared by @handle»). */
export function OwnerFace({ owner, className }: { owner: OwnerCard; className: string }) {
  // Ola 8: their BeatGaler picture, where the server has pictures and they made theirs.
  const look = useOwnerLook(owner.userId);
  if (look?.length) return <span className={className} title={`Shared by @${owner.handle}`} role="img" aria-label={`Shared by ${owner.displayName || owner.handle}`}>
    <ProfileLook layers={look} size={24} className="bgl-owner-look" /></span>;
  return <img className={className} src={ownerAvatar(owner)} alt={`Shared by ${owner.displayName || owner.handle}`} title={`Shared by @${owner.handle}`} draggable={false} />;
}
