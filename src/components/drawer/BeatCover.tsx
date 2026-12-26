// The cover on the left of the beat object: an image dropped on it or chosen from the device opens the crop, which the Drawer shows.
import { useRef, useState, type DragEvent, type ReactNode } from "react";
import { Button } from "../../design-system/components";
import type { Beat } from "../../types";
import { Artwork } from "../Artwork";

const IMAGE_TYPES = "image/jpeg,image/png,image/webp,image/bmp,image/gif,image/avif";

/** Reads an image as the data URL the crop works on. */
function readImage(file: File, onImage: (dataUrl: string) => void, onError: (text: string) => void) {
  if (file.type && !file.type.startsWith("image/")) { onError("Artwork must be an image file."); return; }
  const reader = new FileReader();
  reader.onload = () => {
    const { result } = reader;
    if (typeof result === "string" && /^data:image\//i.test(result) && result.length >= 32) onImage(result);
    else onError("Could not decode the selected artwork image.");
  };
  reader.onerror = () => onError(`Could not read artwork: ${String(reader.error ?? "FileReader failed")}`);
  reader.readAsDataURL(file);
}

export function BeatCover({ data, size, fixed, onCrop, onRemove, onError, children }: {
  data: Beat; size: number; /** A copy keeps the author's cover. */ fixed: boolean;
  onCrop: (image: string) => void; onRemove: () => void; onError: (text: string) => void;
  /** In place of the buttons that change the cover, where it can't be changed. */ children?: ReactNode;
}) {
  const [dropping, setDropping] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const read = (file: File) => { if (!fixed) readImage(file, onCrop, onError); };
  const drop = (event: DragEvent) => {
    event.preventDefault(); event.stopPropagation(); setDropping(false);
    const file = event.dataTransfer.files?.[0];
    if (file) read(file);
    else onError("That image can't be read from here. Use Add cover to choose it.");
  };
  return <>
    <div className="bgo-beat-cover" data-beatgaler-drop-owner="local" data-artwork-drop data-drop={dropping ? "" : undefined}
      onDragOver={(event) => { event.preventDefault(); event.stopPropagation(); setDropping(true); }}
      onDragLeave={(event) => { event.preventDefault(); setDropping(false); }} onDrop={drop}>
      <Artwork beat={data} size={size} />
    </div>
    {children ?? (!fixed && (
      <div className="bgo-acts">
        <Button size={36} onClick={() => input.current?.click()}>{data.image_base64 ? "Change cover" : "Add cover"}</Button>
        {data.image_base64 && <>
          <Button size={36} onClick={() => onCrop(data.image_base64!)}>Crop</Button>
          <Button size={36} variant="danger" onClick={onRemove}>Remove</Button>
        </>}
      </div>
    ))}
    <input ref={input} type="file" hidden accept={IMAGE_TYPES}
      onChange={(event) => { const file = event.target.files?.[0]; if (file) read(file); event.currentTarget.value = ""; }} />
  </>;
}
