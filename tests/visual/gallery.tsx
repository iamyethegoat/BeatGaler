/** Visual QA only. This entry is excluded from the production build.
 * Renders GalleryChrome, catalog BeatCards and Player with isolated UI state.
 * No accounts, Cloud calls, user data or real audio are used by this fixture.
 */
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import GalleryChrome from "../../src/features/design/GALLERY/GalleryChrome";
import { AccountMenu } from "../../src/features/library/shell/HeaderMenus";
import { CatalogBeatCard } from "../../src/features/library/catalog/CatalogBeatCards";
import Player from "../../src/components/Player";
import { useTagFilterState } from "../helpers/useTagFilterState";
import { useTagColors } from "../../src/lib/tagColors";
import { selectFilteredAndSortedBeats } from "../../src/features/library/librarySelectors";
import { getProceduralBeatBackgroundDataUrl } from "../../src/lib/proceduralBeatBackground";
import type { SortKey } from "../../src/features/library/librarySelectors";
import type { Beat } from "../../src/types";
import { createBuyerApi } from "../../src/features/store/buyerApi";
import { purchases } from "../../src/features/store/orders/purchases";
import "../../src/styles/design-foundations.css";

const names = ["Night Drive", "Amethyst", "Blue Hour", "Slow Motion", "Afterglow", "Velvet", "Orbit", "Dawn"];
const tags = ["Ambient", "Dark", "Melodic", "Trap", "Textures", "Late Night", "Synth", "Cinematic"];
const beats = Array.from({length:24},(_,i)=>({
  id:`visual-${i}`,name:`${names[i%names.length]} ${i+1}`,folder_path:"",mp3_path:"",wav_path:null,playback_path:"",
  bpm:String(90+i*3),key:i%2?"D minor":"A major",tags:[tags[i%8],tags[(i+2)%8],tags[(i+3)%8],tags[(i+5)%8]],rating:1+i%5,
  image_base64:getProceduralBeatBackgroundDataUrl(`visual-${i}`),color:"#0c0c0c",color2:"#0c0c0c",needs_resolution:false,
  has_wav:false,has_stems:false,has_samples:false,samples_path:null,has_flp:false,has_als:false,stems_path:null,flp_path:null,als_path:null,
  other_files:[],has_loop:false,loop_path:null,cloud_status:"CLOUD_ONLY",
  // copies.tsx: the tenth beat is a saved copy of someone else's.
  ...(i===9&&new URLSearchParams(window.location.search).has("copy")?{copy:{}}:{}),
})) as Beat[];
const noop=()=>{};
// `&store`: with the account's purchases, from the store's doubles (scripts/prueba-manual/sonda-tienda-compra.mjs).
if (new URLSearchParams(window.location.search).has("store")) purchases.open(createBuyerApi());
if (new URLSearchParams(window.location.search).has("noWebgl")) {
  const original=HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext=function(type:any,...args:any[]):any {
    return type==="webgl2" ? null : (original as any).call(this,type,...args);
  } as any;
}
function GalleryFixture() {
  const filter=useTagFilterState(); const tagColors=useTagColors();
  const [search,setSearch]=useState("");const [sortBy,setSortBy]=useState<SortKey>("manual");const [sortOrder,setSortOrder]=useState<"asc"|"desc">("asc");
  const [selectMode,setSelectMode]=useState(false);const [selectedIds,setSelected]=useState(new Set<string>());
  const [currentBeat,setCurrentBeat]=useState<Beat|null>(beats[0]);const [playing,setPlaying]=useState(false);
  const [progress,setProgress]=useState(1/6);const [volume,setVolume]=useState(.7);
  const [notice,setNotice]=useState("");
  const sorted=selectFilteredAndSortedBeats(beats,search,filter.includedTags,filter.excludedTags,sortBy,"any");
  const filtered=sortOrder==="desc"?[...sorted].reverse():sorted;
  const finishSelection = () => { setSelectMode(false); setSelected(new Set()); };
  const showNotice = (message: string) => setNotice(message);
  const play = (beat: Beat) => {
    setPlaying(beat.id === currentBeat?.id ? !playing : true);
    setCurrentBeat(beat);
  };
  const select = (beat: Beat | null) => {
    setSelectMode(true);
    if (!beat) return;
    setSelected(current => {
      const next = new Set(current);
      if (next.has(beat.id)) next.delete(beat.id);
      else next.add(beat.id);
      return next;
    });
  };
  const advance = (offset: number) => {
    const index = currentBeat ? beats.indexOf(currentBeat) : 0;
    setCurrentBeat(beats[(index + offset + beats.length) % beats.length]);
  };
  const detail = () => showNotice("Detail handler invoked (fixture only)");
  const add = () => showNotice("Add beat handler invoked (fixture only)");
  const frequencies = new Map<string, number>();
  return (
    <div className="bg-root bg-design lab-gallery-page bg-product-gallery bgs-page">
      <GalleryChrome scope={{
        ...filter, tagColors, allTags: tags, search, setSearch, sortBy, sortOrder, setSortBy: (sort, order) => { setSortBy(sort); setSortOrder(order); },
        displayedBeats: filtered, selectMode, finishSelection, toggleSelection: select,
        handleTagClick: (tag, event) => filter.toggleTagFilter(tag, event.altKey ? "exclude" : "include"),
        openTagRename: () => showNotice("Rename handler invoked (fixture only)"),
        account: <AccountMenu onUpgrade={() => showNotice("Upgrade handler invoked (fixture only)")}
          onAction={action => showNotice(action === "settings" ? "Settings handler invoked (fixture only)" : "Logout handler invoked (fixture only)")} />,
      }} />
      <div className="lab-gallery-main" data-library-scroll>
        <div className="lab-gallery-grid">
          {filtered.map(beat => (
            <CatalogBeatCard key={beat.id} beat={beat} tagFrequency={frequencies}
              playing={playing && beat.id === currentBeat?.id}
              selected={selectedIds.has(beat.id)} selectedCount={selectedIds.size} selectMode={selectMode}
              networkOnline onPlay={play} onWarm={noop} onEdit={detail}
              onDelete={noop} onAddToQueue={noop} onCloudFiles={noop} onToggleSelect={select}
              onBulkEdit={noop} onBulkDelete={noop} />
          ))}
        </div>
      </div>
      {currentBeat && <Player beat={currentBeat} playing={playing} progress={progress} duration={180} volume={volume}
        queue={[]} currentIndex={-1} showQueue={false} canShowQueue={false} shuffleEnabled={false} repeatMode="off"
        onToggle={() => setPlaying(value => !value)} onSeek={setProgress}
        onPrev={() => advance(-1)} onNext={() => advance(1)} onVolumeChange={setVolume}
        onToggleShuffle={noop} onCycleRepeat={noop} onToggleQueue={noop} onPlayQueueIndex={noop}
        canAddBeat onAddBeat={add} onEdit={detail} onDelete={noop} onAddToQueue={noop} />}
      <div role="status" style={{ position: "fixed", bottom: 0, left: 0, zIndex: 20000 }}>{notice}</div>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<GalleryFixture />);
