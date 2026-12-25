// The playbar, wherever something plays: the phone's own player on a phone, where the computer's capsule (480 px at least) does not fit, and that
// capsule anywhere else. Each is fetched only where it is used.
import { isPhone, usePhone } from "../lib/phone";
import { later } from "./later";
import type { PlayerProps } from "./playbarParts";

const Bar = later(() => import("./Player").then((module) => module.default));
const PhoneBar = later(() => import("../features/phone/PhonePlayer").then((module) => module.PhonePlayer));

function DevicePlaybar({ lockScreen, ...props }: PlayerProps & { /** Off where the audio's own engine tells the lock screen (sharePlayer, that also knows the cover and whose beat it is). */ lockScreen?: boolean }) {
  return usePhone() ? <PhoneBar {...props} lockScreen={lockScreen} /> : <Bar {...props} />;
}
/** `preload`: ahead of the first Play, so the bar is there as soon as it sounds. */
export const Playbar = Object.assign(DevicePlaybar, { preload: () => (isPhone() ? PhoneBar : Bar).preload() });
