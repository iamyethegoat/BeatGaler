/** Visual QA only (excluded from the production build): a saved copy over the Gallery fixture.
 * `?copy=object` its beat object, `?copy=deleted` the same once the author's account is gone, `?copy=menu` its card menu.
 * No accounts, Cloud calls or user data.
 */
import React from "react";
import { createRoot } from "react-dom/client";
import Drawer from "../../src/components/Drawer";
import { getProceduralBeatBackgroundDataUrl } from "../../src/lib/proceduralBeatBackground";
import type { Beat } from "../../src/types";

await import("./gallery");
const view = new URLSearchParams(window.location.search).get("copy");
const noop = () => {};
if (view === "menu") {
  for (let tries = 0; tries < 100; tries++) {
    const more = document.querySelector<HTMLButtonElement>('[data-beat-card-id="visual-9"] .bg-card-more');
    if (more) { more.click(); break; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
} else {
  const cover = getProceduralBeatBackgroundDataUrl("visual-9");
  const file = (name: string) => ({ object_id: `catalog:${name}`, revision: "1", filename: name });
  const haze = {
    id: "visual-9", name: "Haze", folder_path: "", mp3_path: "", wav_path: null, playback_path: "", bpm: "84", key: "A major", tags: ["ambient", "sampled", "soul", "chill"], rating: 3,
    image_base64: cover, image_preview_base64: cover, color: "#0c0c0c", color2: "#0c0c0c", needs_resolution: false, has_wav: true, has_stems: false, has_samples: false, samples_path: null,
    has_flp: false, has_als: false, stems_path: null, flp_path: null, als_path: null, other_files: [], has_loop: false, loop_path: null, cloud_status: "SYNCED",
    assets: { master: file("haze.mp3"), wav: file("haze_master.wav"), artwork: null, project: null, samples: null, stems: null, loop: null },
    copy: { source: view === "deleted" ? null : { userId: "u-sol", handle: "sol.wav" } },
  } as Beat;
  const host = document.body.appendChild(document.createElement("div"));
  createRoot(host).render(<Drawer beat={haze} mode="detail" onClose={noop} onReleaseAudio={noop} onPlay={noop} onDownload={noop} onPublish={noop} />);
}
