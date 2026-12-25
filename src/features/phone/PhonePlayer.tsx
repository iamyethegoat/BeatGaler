// The player on a phone, on the desktop playbar's own wiring (PlayerProps): a small glass capsule over the Gallery and, on a tap,
// the large player as a sheet. The title (small, only its words move) and the cover (large) also swipe sideways to the previous or next beat.
import { useEffect, useRef, useState, useSyncExternalStore, type HTMLAttributes, type ReactNode } from "react";
import { ObjectLayer } from "../../components/ObjectLayer";
import { Artwork } from "../../components/ui";
import { PlaybarSeek, PlaybarSymbol, QueueList, RepeatIcon, ShuffleIcon, playbarActions, type PlayerProps } from "../../components/playbarParts";
import { Button, GlassObject, Icon } from "../../design-system/components";
import { cloneDrawn } from "../../design-system/cloneDrawn";
import { pullsSheet } from "../../design-system/phoneLayers";
import { usePointerGesture } from "../../design-system/usePointerGesture";
import { playerMetaLabel, playerToggleTitle } from "../components/componentLogic";
import type { AudioClock } from "../../hooks/useAudio";
import queuePng from "../../assets/player-icons/music.note.list.png";
import backwardFillPng from "../../assets/player-icons/backward.fill.png";
import forwardFillPng from "../../assets/player-icons/forward.fill.png";
import { PhoneMenuSheet } from "./PhoneMenuSheet";
import "./phone-player.css";

/** A sideways swipe changes the beat past this distance (px) or this speed (px/ms). */
const SWIPE_PX = 64, SWIPE_SPEED = .4;
/** A swipe whose beat never came (nothing before or after it) gives the old one back after this long. */
const SWIPE_GIVE_UP_MS = 1500;
/** The beat that leaves is taken away once it is out, should its transition never say so. */
const SWIPE_OUT_MS = 600;

/** The beat shown where it can be swiped sideways for the next or the previous one: it follows the finger, leaves by the side it was
 *  pushed to and the new one comes in from the other, both at once when the new one is already the player's. They move inside a
 *  track of their own, so the `lead` (the cover) and the `end` beside it stay still and are never drawn over. `pull`: it is also
 *  where its sheet is pulled down from (phoneLayers.ts), so a finger that goes up or down is the sheet's. */
function BeatSwipe({ beatId, step, onTap, pull = false, lead, end, children, ...div }: HTMLAttributes<HTMLDivElement> & {
  beatId: string; step: ((by: 1 | -1) => void) | null; onTap?: () => void; pull?: boolean; lead?: ReactNode; end?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  /** The gesture is this one's (sideways) or the sheet's; null until the finger's first step says. */
  const mine = useRef<boolean | null>(null);
  const slide = () => ref.current?.querySelector<HTMLElement>("[data-slide]:not([data-leaving])");
  usePointerGesture(ref, {
    edgeGuard: true,
    start(event, gesture) {
      if ((event.target as Element).closest("button")) return false;
      mine.current = null;
      gesture.lock = true;
    },
    move(dx, dy) {
      mine.current ??= !pull || !pullsSheet(dx, dy);
      const node = mine.current && slide();
      // With a single beat there is nowhere to go: it only gives a little.
      if (node) { node.style.transition = "none"; node.style.transform = `translateX(${step ? dx : dx * .2}px)`; }
    },
    end(dx, _dy, vx) {
      const by = dx < 0 ? 1 : -1, node = slide();
      if (mine.current && step && (Math.abs(dx) > SWIPE_PX || vx * -by > SWIPE_SPEED)) {
        ref.current!.dataset.dir = by > 0 ? "next" : "prev";
        if (node) {
          // A copy of the beat that was swiped away goes on out from where the finger left it, while the slide itself waits out of
          // sight: the next beat comes in when it is the player's (a new slide). Should no other beat come, this one returns.
          const leaving = cloneDrawn(node);
          leaving.dataset.leaving = ""; leaving.setAttribute("aria-hidden", "true");
          node.parentElement!.append(leaving);
          node.style.opacity = "0";
          void leaving.offsetWidth; // it starts from where it is
          leaving.style.transition = ""; leaving.style.transform = `translateX(${-by * 100}%)`; leaving.style.opacity = "0";
          const remove = () => leaving.remove();
          leaving.addEventListener("transitionend", remove); window.setTimeout(remove, SWIPE_OUT_MS);
          window.setTimeout(() => { if (slide() === node) node.removeAttribute("style"); }, SWIPE_GIVE_UP_MS);
        }
        step(by);
        return;
      }
      node?.removeAttribute("style");
    },
    tap: onTap,
  });
  // A beat that came in after a swipe forgets its side, so the one after it (the song ended) just appears.
  return <div ref={ref} data-sheet-pull={pull ? "" : undefined} {...div}>{lead}<div data-track=""><div key={beatId} data-slide="" onAnimationEnd={() => { delete ref.current?.dataset.dir; }}>{children}</div></div>{end}</div>;
}

const minutes = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
/** Played and left, under the seek bar: with it, the only part that follows the song. */
function Times({ clock }: { clock: AudioClock }) {
  const { progress, duration } = useSyncExternalStore(clock.subscribe, clock.get);
  return <div className="bgp-times"><span>{minutes(progress * duration)}</span><span>-{minutes(duration * (1 - progress))}</span></div>;
}

const setAction = (session: MediaSession, action: MediaSessionAction, run: (() => void) | null) => {
  try { session.setActionHandler(action, run); } catch { /* an action this browser does not know */ }
};
/** The lock screen and the headphones: the beat's name, and their play, pause, next and previous. */
function useMediaSession({ beat, playing, onToggle, onNext, onPrev, controlsDisabled }: PlayerProps, on: boolean) {
  const latest = useRef({ onToggle, onNext, onPrev });
  latest.current = { onToggle, onNext, onPrev };
  const session = on && typeof navigator !== "undefined" && "mediaSession" in navigator && typeof MediaMetadata === "function" ? navigator.mediaSession : null;
  useEffect(() => {
    if (!session) return;
    session.metadata = new MediaMetadata({ title: beat.name, artist: playerMetaLabel(beat.key, beat.bpm) });
    setAction(session, "play", () => latest.current.onToggle());
    setAction(session, "pause", () => latest.current.onToggle());
    setAction(session, "nexttrack", controlsDisabled ? null : () => latest.current.onNext());
    setAction(session, "previoustrack", controlsDisabled ? null : () => latest.current.onPrev());
  }, [session, beat.name, beat.key, beat.bpm, controlsDisabled]);
  useEffect(() => { if (session) session.playbackState = playing ? "playing" : "paused"; }, [session, playing]);
  useEffect(() => session ? () => { // the player is gone: nothing left to show or to press
    for (const action of ["play", "pause", "nexttrack", "previoustrack"] as const) setAction(session, action, null);
    session.metadata = null;
    session.playbackState = "none";
  } : undefined, [session]);
}

export function PhonePlayer({ lockScreen = true, ...props }: PlayerProps & { /** Off where the audio's own engine tells the lock screen (VisitorPlayer). */ lockScreen?: boolean }) {
  const { beat, playing, loading, clock, progress, queue, currentIndex, showQueue, shuffleEnabled, repeatMode, controlsDisabled = false,
    onToggle, onSeek, onPrev, onNext, onToggleShuffle, onCycleRepeat, onToggleQueue, onPlayQueueIndex, onAddBeat } = props;
  const [open, setOpen] = useState(false);
  const [menu, setMenu] = useState(false);
  const seek = useRef<HTMLDivElement | null>(null);
  const step = controlsDisabled ? null : (by: 1 | -1) => (by > 0 ? onNext : onPrev)();
  const close = () => { setOpen(false); setMenu(false); if (showQueue) onToggleQueue(); };
  useMediaSession(props, lockScreen);

  const meta = playerMetaLabel(beat.key, beat.bpm);
  const actions = playbarActions(props);
  const toggle = playerToggleTitle(playing), toggleIcon = playing ? "pause" : "play";
  return (
    <>
      <div className="bg-root bgp-dock">
        <BeatSwipe className="bgp-mini" beatId={beat.id} step={step} onTap={() => setOpen(true)} role="button" tabIndex={0} aria-label={`Now playing: ${beat.name}`}
          onKeyDown={(event) => { if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); setOpen(true); } }}
          lead={<Artwork beat={beat} size={44} radius={8} />} end={<Button variant="bare" icon={toggleIcon} label={toggle} aria-busy={loading || undefined} onClick={onToggle} />}>
          <div className="bgp-now"><b>{beat.name}</b><small>{meta}</small></div>
        </BeatSwipe>
        {onAddBeat && <Button className="bgp-add" float icon="plus" label="Add beat" onClick={onAddBeat} />}
      </div>

      {open && (
        <ObjectLayer kind="player" onClose={close}>
          <GlassObject size="large" tint={beat.image_preview_base64 || beat.image_base64} labelledBy="bgp-title">
            <div className="bgp-sheet" data-playing={playing ? "" : undefined}>
              <BeatSwipe className="bgp-cover" beatId={beat.id} step={step} pull><Artwork beat={beat} size={340} fill radius={16} /></BeatSwipe>
              <div className="bgp-head">
                <div className="bgp-now"><b id="bgp-title">{beat.name}</b><small>{meta}</small></div>
                <Button size={36} label="Queue" aria-pressed={showQueue} disabled={controlsDisabled} onClick={onToggleQueue}><PlaybarSymbol src={queuePng} size={18} /></Button>
                <Button size={36} icon="more" label="More" disabled={actions.length === 0} onClick={() => setMenu(true)} />
              </div>
              <PlaybarSeek barRef={seek} clock={clock} progress={progress} onSeek={onSeek} />
              {clock && <Times clock={clock} />}
              <div className="bgp-transport">
                <button type="button" aria-label="Shuffle" aria-pressed={shuffleEnabled} disabled={controlsDisabled} onClick={onToggleShuffle}><ShuffleIcon active={shuffleEnabled} /></button>
                <button type="button" aria-label="Previous" disabled={controlsDisabled} onClick={onPrev}><PlaybarSymbol src={backwardFillPng} size={30} /></button>
                <button type="button" className="bgp-play" aria-label={toggle} aria-busy={loading || undefined} onClick={onToggle}><Icon name={toggleIcon} /></button>
                <button type="button" aria-label="Next" disabled={controlsDisabled} onClick={onNext}><PlaybarSymbol src={forwardFillPng} size={30} /></button>
                <button type="button" aria-label="Repeat" aria-pressed={repeatMode !== "off"} disabled={controlsDisabled} onClick={onCycleRepeat}><RepeatIcon mode={repeatMode} /></button>
              </div>
            </div>
          </GlassObject>
        </ObjectLayer>
      )}
      {open && showQueue && (
        <ObjectLayer kind="over" onClose={onToggleQueue}>
          <GlassObject size="small" title="Up Next">
            <div className="bg-menu bg-playbar-queue bgp-list">
              {queue.length ? <QueueList queue={queue} currentIndex={currentIndex} onPlay={onPlayQueueIndex} /> : <h5>Nothing in queue</h5>}
            </div>
          </GlassObject>
        </ObjectLayer>
      )}
      {open && menu && <PhoneMenuSheet title={beat.name} items={actions} onClose={() => setMenu(false)} onPick={(id) => { close(); actions.find((action) => action.id === id)?.run(); }} />}
    </>
  );
}
