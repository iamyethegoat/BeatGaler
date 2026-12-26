// A person's card (Studio, Gallery2 Visual: the People card; «Requested», variant A). Friends only, no followers:
// Add friend → Requested (pressing it again cancels) → Friends; a request from them is accepted here or in the Inbox.
import { useEffect, useId, useState } from "react";
import { GlassObject } from "../../../design-system/components";
import type { Notice } from "../../../lib/notice";
import { findDiscoverablePerson } from "../socialApi";
import { FriendRequestButton } from "../FriendRequestButton";
import { parsePublicProfileRoute, publicProfilePath } from "../../profile/publicProfileApi";
import type { PersonItem, Relationship, SocialApi } from "../socialApi";
import { UserFace } from "../UserFace";
import { memberName } from "../../profile/memberName";

export function PersonCard({ item, api, onClose, onRelationship, onNotice }: {
  item: PersonItem; api: SocialApi; onClose: () => void; onRelationship: (relationship: Relationship) => void; onNotice: (notice: Notice) => void;
}) {
  const heading = useId();
  const { user, relationship, status, counts } = item;
  const [verifiedHandle, setVerifiedHandle] = useState<string>();
  useEffect(() => {
    if (!parsePublicProfileRoute(publicProfilePath(user))) return;
    const controller = new AbortController();
    void findDiscoverablePerson(api, user.handle, controller.signal).then(person => {
      if (!controller.signal.aborted && person?.user.userId === user.userId) setVerifiedHandle(user.handle);
    }).catch(() => {});
    return () => controller.abort();
  }, [api, user.handle, user.userId]);
  const gallery = verifiedHandle === user.handle && parsePublicProfileRoute(publicProfilePath(user));

  return (
    <GlassObject size="small" labelledBy={heading} onClose={onClose}>
      <div className="bgs-person">
        <UserFace userId={user.userId} size={96} /><h2 id={heading}>{memberName(user.handle, user.number)}{user.number != null && <span className="bgs-number"> #{user.number}</span>}</h2>
        {user.line && <p>{user.line}</p>}
        {status && <p>{status.text}</p>}
        <div className="bgs-counts"><div><b>{counts.friends}</b><span>{counts.friends === 1 ? "Friend" : "Friends"}</span></div>{counts.beats !== undefined && <div><b>{counts.beats}</b><span>{counts.beats === 1 ? "Beat" : "Beats"}</span></div>}</div>
        {gallery && <a className="bg-btn" data-variant="primary" data-size="48" href={publicProfilePath(gallery)}>View gallery</a>}
        <FriendRequestButton user={user} relationship={relationship} api={api} onRelationship={onRelationship} onNotice={onNotice} size={48} />
      </div>
    </GlassObject>
  );
}
