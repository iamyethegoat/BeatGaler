// Ola 8: one picture, wherever it shows (account button, Edit profile, the profile page, the owner of a shared folder): the layers
// the server sends, drawn back to front in the 1024 frame and cut to a circle. Silhouette = head circle (512,448 r180) + body circle
// (512,1024 r360). Under 40 px only the background, the silhouette, the head piece and the hat are drawn, so it still reads.
import { memo, useId } from "react";
import type { LookAsset, LookLayer } from "./looksApi";
import { headPaint } from "./looksApi";
import { scopeIds, usePiece } from "./lookAssets";
import "./looks.css";

const HEAD = { cx: 512, cy: 448, r: 180 };
const BODY = { cx: 512, cy: 1024, r: 360 };
const SMALL_SLOTS = new Set(["BACKGROUND", "SILHOUETTE", "HEAD", "HAT"]);
/** What turns with a tilt: the person, not the background or the extras. */
const TURNS = new Set(["SILHOUETTE", "HEAD", "NECK", "EYES", "HAT", "EARS"]);

function Piece({ src, color, suffix }: { src: string; color: string; suffix: string }) {
  const markup = usePiece(src);
  if (!markup) return null;
  return <g color={color} data-piece={src} dangerouslySetInnerHTML={{ __html: scopeIds(markup, suffix) }} />;
}

function Fill({ asset, id }: { asset: LookAsset; id: string }) {
  if (asset.kind === "COLOR") return <rect width="1024" height="1024" fill={asset.color} />;
  if (asset.kind === "GRADIENT") {
    const rad = ((asset.angle - 90) * Math.PI) / 180;
    const [dx, dy] = [Math.cos(rad) / 2, Math.sin(rad) / 2];
    return <>
      <defs><linearGradient id={id} x1={0.5 - dx} y1={0.5 - dy} x2={0.5 + dx} y2={0.5 + dy}>
        {asset.stops.map((stop, index) => <stop key={index} offset={asset.stops.length === 1 ? 0 : index / (asset.stops.length - 1)} stopColor={stop} />)}
      </linearGradient></defs>
      <rect width="1024" height="1024" fill={`url(#${id})`} />
    </>;
  }
  if (asset.kind === "IMAGE") return <image href={asset.src} width="1024" height="1024" preserveAspectRatio="xMidYMid slice" />;
  return null;
}

function Layer({ layer, head, suffix }: { layer: LookLayer; head: string; suffix: string }) {
  const { asset } = layer;
  if (layer.slot === "SILHOUETTE") {
    if (asset.kind === "COLOR") return <g fill={asset.color} data-slot="SILHOUETTE"><circle {...BODY} /><circle {...HEAD} /></g>;
    if (asset.kind === "SVG") return <Piece src={asset.src} color={head} suffix={suffix} />;
    return null;
  }
  if (layer.slot === "BACKGROUND" && asset.kind !== "SVG") return <g data-slot="BACKGROUND"><Fill asset={asset} id={`bg-${suffix}`} /></g>;
  if (asset.kind === "SVG") return <Piece src={asset.src} color={head} suffix={`${layer.slot}-${suffix}`} />;
  if (asset.kind === "IMAGE") return <image href={asset.src} width="1024" height="1024" />;
  return null;
}

/** `layers` empty (no picture yet): the plain silhouette on a quiet background. `label` names the picture for screen readers. */
export const ProfileLook = memo(function ProfileLook({ layers, size, label, className, ring }: {
  layers: readonly LookLayer[]; size: number; label?: string; className?: string; /** A thin light ring, for a picture on a picture. */ ring?: boolean;
}) {
  const suffix = useId().replace(/[^a-zA-Z0-9]/g, "");
  const head = headPaint(layers);
  const drawn = size < 40 ? layers.filter((layer) => SMALL_SLOTS.has(layer.slot)) : layers;
  const tilt = drawn.find((layer) => layer.slot === "TILT")?.asset;
  const degrees = tilt?.kind === "TILT" ? tilt.degrees : 0;
  const front = drawn.find((layer) => layer.slot === "BACKGROUND")?.asset;
  const turning = drawn.filter((layer) => TURNS.has(layer.slot));
  const before = drawn.filter((layer) => layer.slot === "BACKGROUND");
  const after = drawn.filter((layer) => !TURNS.has(layer.slot) && layer.slot !== "BACKGROUND" && layer.slot !== "TILT");
  return (
    <svg className={className ? `bgl-look ${className}` : "bgl-look"} viewBox="0 0 1024 1024" width={size} height={size} role={label ? "img" : undefined}
      aria-label={label} aria-hidden={label ? undefined : true} data-ring={ring ? "" : undefined} data-empty={layers.length ? undefined : ""}>
      <defs><clipPath id={`c-${suffix}`}><circle cx="512" cy="512" r="512" /></clipPath></defs>
      <g clipPath={`url(#c-${suffix})`}>
        {layers.length ? <>
          {before.map((layer) => <Layer key={layer.slot} layer={layer} head={head} suffix={suffix} />)}
          <g transform={degrees ? `rotate(${degrees} 512 512)` : undefined}>
            {turning.map((layer) => <Layer key={layer.slot} layer={layer} head={head} suffix={suffix} />)}
          </g>
          {front?.kind === "SVG" && front.front && <Piece src={front.front} color={head} suffix={`front-${suffix}`} />}
          {after.map((layer) => <Layer key={layer.slot} layer={layer} head={head} suffix={suffix} />)}
        </> : <>
          <rect width="1024" height="1024" className="bgl-look-blank" />
          <g className="bgl-look-blank-person"><circle {...BODY} /><circle {...HEAD} /></g>
        </>}
      </g>
    </svg>
  );
});
