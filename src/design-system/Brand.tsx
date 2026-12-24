import type { MouseEventHandler } from "react";
import { BetaTag } from "./BetaTag";

/** BeatGaler's name at the start of a visitor's page (a profile, a link, an order, the guest gallery): one size and one look in all of them. */
export const Brand = ({ onClick }: { onClick?: MouseEventHandler<HTMLAnchorElement> }) => <a className="bg-brand" href="/" aria-label="BeatGaler home" onClick={onClick}>beat galer<BetaTag /></a>;
