// The playbar of a page without a Gallery behind it (a shared link, a public profile): the phone's own player on a phone, where the
// computer's capsule (480 px at least) does not fit, and that capsule anywhere else. Each is fetched only where it is used.
import { lazy, Suspense } from "react";
import type { PlayerProps } from "../components/Player";
import { isPhoneShown, usePhone } from "../lib/phone";

const loadBar = () => import("../components/Player");
const loadPhone = () => import("../features/phone/PhonePlayer");
const Bar = lazy(loadBar);
const PhoneBar = lazy(() => loadPhone().then((module) => ({ default: module.PhonePlayer })));

/** Ahead of the first Play, so the bar is there as soon as it sounds. */
export const preloadVisitorPlayer = () => (isPhoneShown() ? loadPhone() : loadBar()).then(() => undefined, () => undefined);

export function VisitorPlayer(props: PlayerProps) {
  // The lock screen is sharePlayer's here: it also knows the cover and whose beat it is.
  return <Suspense fallback={null}>{usePhone() ? <PhoneBar {...props} lockScreen={false} /> : <Bar {...props} />}</Suspense>;
}
