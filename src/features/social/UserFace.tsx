// A person's face, the one place that draws it: the picture they made in BeatGaler; until they make one, the plain silhouette.
import { ProfileLook } from "../looks/ProfileLook";
import { useOwnerLook } from "../looks/ownerLooks";
import type { LookLayer } from "../looks/looksApi";

const NONE: readonly LookLayer[] = [];

export function UserFace({ userId, size, className }: { userId: string | null | undefined; size: number; className?: string }) {
  return <ProfileLook layers={useOwnerLook(userId) ?? NONE} size={size} className={className} />;
}

/** The owner's face on what a friend shares with me, named for screen readers and on hover. */
export function OwnerFace({ owner, className }: { owner: { userId: string; handle: string; displayName: string }; className: string }) {
  return <span className={className} title={`Shared by @${owner.handle}`} role="img" aria-label={`Shared by ${owner.displayName || owner.handle}`}>
    <UserFace userId={owner.userId} size={24} className="bgl-owner-look" /></span>;
}
