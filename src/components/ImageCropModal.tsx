// The square crop of a cover: drag to place it, zoom to come closer. An object over the editor, so Escape closes only this one.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { Button, GlassObject } from "../design-system/components";
import { COVER_JPEG_QUALITY, drawCoverCanvas } from "../lib/coverImage";
import { OverLayer } from "./ObjectLayer";

type Point = { x: number; y: number };

interface Props {
  imageSrc: string;
  onCancel: () => void;
  /** The cropped image and the square it came from, as fractions of the original. */
  onConfirm: (croppedDataUrl: string, crop: { x: number; y: number; w: number; h: number; unit: "ratio" }) => void;
}

const CENTER: Point = { x: 0, y: 0 };

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export default function ImageCropModal({ imageSrc, onCancel, onConfirm }: Props) {
  const square = useRef<HTMLDivElement>(null);
  /** Side of the square as it is on screen: a phone is narrower than the window of a computer. */
  const [side, setSide] = useState(340);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState(CENTER);
  const [dragging, setDragging] = useState(false);
  const imgRef = useRef<HTMLImageElement>(null);
  const drag = useRef({ from: CENTER, origin: CENTER });

  useLayoutEffect(() => {
    const measure = () => setSide((before) => square.current?.clientWidth || before);
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  /** Screen pixels per pixel of the image: at zoom 1 its short side fills the square. */
  const scale = natural ? Math.max(side / natural.w, side / natural.h) * zoom : 1;
  /** The image never leaves a gap inside the square. */
  const inside = (next: Point): Point => {
    if (!natural) return next;
    const maxX = Math.max(0, (natural.w * scale - side) / 2);
    const maxY = Math.max(0, (natural.h * scale - side) / 2);
    return { x: clamp(next.x, -maxX, maxX), y: clamp(next.y, -maxY, maxY) };
  };
  useEffect(() => { setOffset(inside); }, [scale]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(true);
    drag.current = { from: { x: event.clientX, y: event.clientY }, origin: offset };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    event.preventDefault();
    const { from, origin } = drag.current;
    setOffset(inside({ x: origin.x + event.clientX - from.x, y: origin.y + event.clientY - from.y }));
  };
  const stopDragging = () => setDragging(false);

  const apply = () => {
    if (!imgRef.current || !natural) return;
    const size = side / scale;
    const x = clamp(natural.w / 2 - offset.x / scale - size / 2, 0, Math.max(0, natural.w - size));
    const y = clamp(natural.h / 2 - offset.y / scale - size / 2, 0, Math.max(0, natural.h - size));
    const dataUrl = drawCoverCanvas(imgRef.current, x, y, size).toDataURL("image/jpeg", COVER_JPEG_QUALITY);
    onConfirm(dataUrl, { x: x / natural.w, y: y / natural.h, w: size / natural.w, h: size / natural.h, unit: "ratio" });
  };

  return (
    <OverLayer onClose={onCancel} dismissable={false}>
      <GlassObject size="small" title="Crop cover (1:1)">
        <div ref={square} className="bgo-crop" data-dragging={dragging ? "" : undefined}
          onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={stopDragging} onPointerLeave={stopDragging}>
          <img ref={imgRef} src={imageSrc} alt="crop" draggable={false}
            onLoad={({ currentTarget: image }) => setNatural({ w: image.naturalWidth, h: image.naturalHeight })}
            style={{ transform: `translate(-50%, -50%) translate(${offset.x}px, ${offset.y}px) scale(${scale})` }} />
        </div>
        <label className="bgo-crop-zoom">
          <span>Zoom</span><span>{zoom.toFixed(2)}x</span>
          <input type="range" aria-label="Zoom" min={1} max={3} step={0.01} value={zoom}
            style={{ "--value": zoom } as CSSProperties} onChange={(event) => setZoom(Number(event.target.value))} />
        </label>
        <div className="bgo-pair">
          <Button size={48} onClick={onCancel}>Cancel</Button>
          <Button variant="primary" size={48} autoFocus onClick={apply}>Apply crop</Button>
        </div>
      </GlassObject>
    </OverLayer>
  );
}
