// The player on a phone, on the desktop playbar's own wiring (PlayerProps): a small glass capsule over the Gallery and, on a tap,
// the large player as a sheet. The title (small) and the cover (large) also swipe sideways to the previous or next beat.
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type HTMLAttributes, type ReactNode } from "react";
import { Artwork } from "../../components/ui";
import { PlaybarSeek, PlaybarSymbol, QueueList, RepeatIcon, ShuffleIcon, playbarActions, type PlayerProps } from "../../components/Player";
import { Button, GlassObject, Icon, Overlay } from "../../design-system/components";
import { pullsSheet } from "../../design-system/phoneLayers";
import { usePointerGesture } from "../../design-system/usePointerGesture";
import { playerMetaLabel, playerToggleTitle } from "../components/componentLogic";
import type { AudioClock } from "../../hooks/useAudio";
import queuePng from "../../assets/player-icons/music.note.list.png";
import backwardFillPng from "../../assets/player-icons/backward.fill.png";
import forwardFillPng from "../../assets/player-icons/forward.fill.png";
import quietPng from "../../assets/player-icons/speaker.fill.png";
import loudPng from "../../assets/player-icons/speaker.3.fill.png";
import { PhoneMenuSheet } from "./PhoneMenuSheet";
import "./phone-player.css";

/** A sideways swipe changes the beat past this distance (px) or this speed (px/ms). */
const SWIPE_PX = 64, SWIPE_SPEED = .4;

/** iOS leaves the volume to the phone's buttons: an audio element there ignores what a page writes. */
function volumeWritable() {
  const probe = document.createElement("audio");
  try { probe.volume = .5; } catch { return false; }
  return probe.volume === .5;
}

/** The beat shown where it can be swiped sideways for the next or the previous one: it follows the finger and the new one comes in
 *  from the side it was called from. `pull`: it is also where its sheet is pulled down from (phoneLayers.ts), so a finger that goes
 *  up or down is the sheet's. `end` stays still beside it. */
function BeatSwipe({ beatId, step, onTap, pull = false, end, children, ...div }: HTMLAttributes<HTMLDivElement> & {
  beatId: string; step: ((by: 1 | -1) => void) | null; onTap?: () => void; pull?: boolean; end?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  /** The gesture is this one's (sideways) or the sheet's; null until the finger's first step says. */
  const mine = useRef<boolean | null>(null);
  const slide = () => ref.current?.querySelector<HTMLElement>("[data-slide]");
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
      const by = dx < 0 ? 1 : -1;
      if (mine.current && step && (Math.abs(dx) > SWIPE_PX || vx * -by > SWIPE_SPEED)) { ref.current!.dataset.dir = by > 0 ? "next" : "prev"; step(by); }
      slide()?.removeAttribute("style");
    },
    tap: onTap,
  });
  // A beat that came in after a swipe forgets its side, so the one after it (the song ended) just appears.
  return <div ref={ref} data-sheet-pull={pull ? "" : undefined} {...div}><div key={beatId} data-slide="" onAnimationEnd={() => { delete ref.current?.dataset.dir; }}>{children}</div>{end}</div>;
}

const minutes = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
/** Played and left, under the seek bar: with it, the only part that follows the song. */
function Times({ clock }: { clock: AudioClock }) {
  const { progress, duration } = useSyncExternalStore(clock.subscribe, clock.get);
  return <div className="bgp-times"><span>{minutes(progress * duration)}</span><span>-{minutes(duration * (1 - progress))}</span></div>;
}

/** The lock screen and the headphones: the beat's name, and their play, pause, next and previous. */
function useMediaSession({ beat, playing, onToggle, onNext, onPrev, controlsDisabled }: PlayerProps) {
  const latest = useRef({ onToggle, onNext, onPrev });
  latest.current = { onToggle, onNext, onPrev };
  const session = typeof navigator !== "undefined" && "mediaSession" in navigator && typeof MediaMetadata === "function" ? navigator.mediaSession : null;
  useEffect(() => {
    if (!session) return;
    session.metadata = new MediaMetadata({ title: beat.name, artist: playerMetaLabel(beat.key, beat.bpm) });
    const set = (action: MediaSessionAction, run: (() => void) | null) => { try { session.setActionHandler(action, run); } catch { /* an action this browser does not know */ } };
    set("play", () => latest.current.onToggle());
    set("pause", () => latest.current.onToggle());
    set("nexttrack", controlsDisabled ? null : () => latest.current.onNext());
    set("previoustrack", controlsDisabled ? null : () => latest.current.onPrev());
  }, [session, beat.name, beat.key, beat.bpm, controlsDisabled]);
  useEffect(() => { if (session) session.playbackState = playing ? "playing" : "paused"; }, [session, playing]);
}

export function PhonePlayer(props: PlayerProps) {
  const { beat, playing, clock, progress, volume, queue, currentIndex, showQueue, shuffleEnabled, repeatMode, controlsDisabled = false,
    onToggle, onSeek, onPrev, onNext, onVolumeChange, onToggleShuffle, onCycleRepeat, onToggleQueue, onPlayQueueIndex, onAddBeat } = props;
  const [open, setOpen] = useState(false);
  const [menu, setMenu] = useState(false);
  const [canSetVolume] = useState(volumeWritable);
  const seek = useRef<HTMLDivElement | null>(null);
  const step = controlsDisabled ? null : (by: 1 | -1) => (by > 0 ? onNext : onPrev)();
  const close = () => { setOpen(false); setMenu(false); if (showQueue) onToggleQueue(); };
  useMediaSession(props);

  const meta = playerMetaLabel(beat.key, beat.bpm);
  const actions = playbarActions(props);
  const toggle = playerToggleTitle(playing), toggleIcon = playing ? "pause" : "play";
  return (
    <>
      <div className="bg-root bgp-dock">
        <BeatSwipe className="bgp-mini" beatId={beat.id} step={step} onTap={() => setOpen(true)} role="button" tabIndex={0} aria-label={`Now playing: ${beat.name}`}
          onKeyDown={(event) => { if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); setOpen(true); } }}
          end={<Button variant="bare" icon={toggleIcon} label={toggle} onClick={onToggle} />}>
          <Artwork beat={beat} size={40} radius={8} />
          <div className="bgp-now"><b>{beat.name}</b><small>{meta}</small></div>
        </BeatSwipe>
        {onAddBeat && <Button className="bgp-add" float icon="plus" label="Add beat" onClick={onAddBeat} />}
      </div>

      {open && (
        <Overlay onClose={close}>
          <GlassObject size="large" tint={beat.image_preview_base64 || beat.image_base64} labelledBy="bgp-title">
            <div className="bgp-sheet" data-playing={playing ? "" : undefined}>
              <BeatSwipe className="bgp-cover" beatId={beat.id} step={step} pull><Artwork beat={beat} size={340} fill radius={16} /></BeatSwipe>
              <div className="bgp-head">
                <div className="bgp-now"><b id="bgp-title">{beat.name}</b><small>{meta}</small></div>
                <Button size={36} icon="more" label="More" disabled={actions.length === 0} onClick={() => setMenu(true)} />
              </div>
              <PlaybarSeek barRef={seek} clock={clock} progress={progress} onSeek={onSeek} />
              {clock && <Times clock={clock} />}
              <div className="bgp-transport">
                <button type="button" aria-label="Shuffle" aria-pressed={shuffleEnabled} disabled={controlsDisabled} onClick={onToggleShuffle}><ShuffleIcon active={shuffleEnabled} /></button>
                <button type="button" aria-label="Previous" disabled={controlsDisabled} onClick={onPrev}><PlaybarSymbol src={backwardFillPng} size={30} /></button>
                <button type="button" className="bgp-play" aria-label={toggle} onClick={onToggle}><Icon name={toggleIcon} /></button>
                <button type="button" aria-label="Next" disabled={controlsDisabled} onClick={onNext}><PlaybarSymbol src={forwardFillPng} size={30} /></button>
                <button type="button" aria-label="Repeat" aria-pressed={repeatMode !== "off"} disabled={controlsDisabled} onClick={onCycleRepeat}><RepeatIcon mode={repeatMode} /></button>
              </div>
              {canSetVolume && (
                <label className="bgp-volume" style={{ "--v": volume } as CSSProperties}>
                  <PlaybarSymbol src={quietPng} size={18} />
                  <input type="range" aria-label="Volume level" min={0} max={1} step={0.01} value={volume} onChange={(event) => onVolumeChange(Number(event.target.value))} />
                  <PlaybarSymbol src={loudPng} size={18} />
                </label>
              )}
              <div className="bgp-foot">
                <button type="button" aria-label="Queue" aria-pressed={showQueue} disabled={controlsDisabled} onClick={onToggleQueue}><PlaybarSymbol src={queuePng} size={22} /></button>
              </div>
            </div>
          </GlassObject>
        </Overlay>
      )}
      {open && showQueue && (
        <Overlay onClose={onToggleQueue}>
          <GlassObject size="small" title="Up Next">
            <div className="bg-menu bg-playbar-queue bgp-list">
              {queue.length ? <QueueList queue={queue} currentIndex={currentIndex} onPlay={onPlayQueueIndex} /> : <h5>Nothing in queue</h5>}
            </div>
          </GlassObject>
        </Overlay>
      )}
      {open && menu && <PhoneMenuSheet title={beat.name} items={actions} onClose={() => setMenu(false)} onPick={(id) => { close(); actions.find((action) => action.id === id)?.run(); }} />}
    </>
  );
}
