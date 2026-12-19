// Ola 8: a piece unlocked at any time (a goal, the month's piece, a gift; owner, 19-dic) gets its screen over the Gallery: one after
// another if several came, each with «Put it on» or «Not now». The Inbox has its notice too (LOOK_UNLOCK, 0113). Escape sets them all
// aside; either way they stop being new (the caller tells the server).
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { PieceReveal, type RevealGroup } from "./PieceReveal";
import { isLooksError, type LooksApi, type LooksMe, type OwnedPiece } from "./looksApi";
import "../../design-system/tokens.css";
import "../../design-system/system.css";
import "./looks.css";

export function UnlockLayer({ api, me, groups, onLooks, onClose }: {
  api: LooksApi; me: LooksMe; groups: readonly RevealGroup[]; onLooks: (me: LooksMe) => void; onClose: () => void;
}) {
  // The screens as they were when the layer opened: wearing a piece changes the account but not the list.
  const [list] = useState(groups);
  const [at, setAt] = useState(0);
  const next = () => { if (at + 1 < list.length) setAt(at + 1); else onClose(); };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const wear = async (item: OwnedPiece): Promise<string | null> => {
    try {
      const saved = await api.equip(me.version, { [item.slot]: item.id });
      onLooks({ ...me, ...saved });
      return null;
    } catch (error) {
      if (isLooksError(error, "INPUT_INVALID")) return "Up to 2 accessories at a time.";
      if (isLooksError(error, "LOOK_VERSION_CONFLICT")) { void api.me().then(onLooks, () => undefined); return "Your picture changed somewhere else. Try again."; }
      return "Couldn't put it on. Try again.";
    }
  };
  const group = list[at];
  if (!group) return null;
  return createPortal(
    <div className="bg-root bg-design bgl-flow-layer bgl-unlock-layer">
      <div className="bgl-flow bgl-unlock" role="dialog" aria-modal="true" aria-label={`Unlocked: ${group.title}`}>
        <span className="bgo-label bgl-unlock-kicker">{list.length > 1 ? `Unlocked · ${at + 1} of ${list.length}` : "Unlocked"}</span>
        <PieceReveal group={group} layers={me.layers} onPutOn={wear} onDone={next} onSkip={next} />
      </div>
    </div>,
    document.body,
  );
}
