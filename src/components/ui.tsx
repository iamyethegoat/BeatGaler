import { useLayoutEffect, useRef, useState } from "react";
import { drawProceduralBeatBackground } from "../lib/proceduralBeatBackground";
import { useCoverThumb } from "../lib/coverThumbs";

// ── Artwork ──────────────────────────────────────────────────
// Fondo procedural de un beat SIN portada, dibujado directamente en un <canvas> (mismas operaciones y píxeles que la imagen PNG de antes):
// codificar el PNG de forma síncrona costaba ~5 ms por tarjeta en el arranque de la Gallery (E80). Sin contexto 2D → degradado, como antes.
function ProceduralCanvas({ beatId, label, onUnavailable }: { beatId: string; label?: string; onUnavailable: () => void }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useLayoutEffect(() => { const c = ref.current; if (c && !drawProceduralBeatBackground(c, beatId)) onUnavailable(); }, [beatId]); // eslint-disable-line react-hooks/exhaustive-deps
  return <canvas ref={ref} {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", display: "block" }} />;
}

export function Artwork({
  beat, size = 160, gallery = false, fill = false, radius = 10,
}: {
  beat: { name: string; image_base64: string | null; image_preview_base64?: string | null; artwork_pending?: boolean; color: string; color2: string; id: string };
  size?: number;
  gallery?: boolean;
  /** The slot decides the size (a phone's card and large player); `size` is then only how sharp the cover is loaded. */
  fill?: boolean;
  radius?: number;
}) {
  const cover = beat.image_preview_base64 || beat.image_base64;
  // A small slot (a card, the Playbar) shows the cover at its display size, never the decoded original (coverThumbs.ts).
  const artworkSrc = useCoverThumb(cover, size);
  // Portada que aún se carga (catálogo, o su copia a tamaño de pantalla): mismo fondo que una portada cuyo <img> todavía no se decodificó.
  // El fondo procedural es el diseño de los beats SIN portada; antes se generaba también aquí y parpadeaba justo antes de la portada real (E80).
  const pending = !artworkSrc && (Boolean(cover) || beat.artwork_pending === true);
  const [proceduralUnavailable, setProceduralUnavailable] = useState<string | null>(null);
  const procedural = !artworkSrc && !pending && proceduralUnavailable !== beat.id;
  const initials = beat.name.split(" ").map((w) => w[0]).join("").slice(0, 2).toUpperCase();
  return (
    <div style={{
      width: fill ? "100%" : size, height: fill ? "100%" : size, borderRadius: radius, flexShrink: 0,
      position: "relative", overflow: "hidden",
      backgroundColor: artworkSrc || pending ? "#000" : "#0c0c0c",
      backgroundImage: artworkSrc || pending || procedural ? undefined : `linear-gradient(135deg, ${beat.color}, ${beat.color2})`,
      backgroundSize: "cover",
      backgroundPosition: "center",
    }} data-artwork-pending={pending ? "true" : undefined}>
      {procedural && <ProceduralCanvas beatId={beat.id} label={gallery ? beat.name : undefined} onUnavailable={() => setProceduralUnavailable(beat.id)} />}
      {artworkSrc ? (
        <img src={artworkSrc} decoding="async" style={{ width: "100%", height: "100%", objectFit: "cover" }} alt={beat.name} />
      ) : pending || (gallery && procedural) ? null : (
        <span style={{
          position: "absolute", bottom: 8, left: 10,
          fontWeight: 300, fontSize: 11,
          color: "rgba(255,255,255,0.28)", letterSpacing: 1,
          textShadow: "0 1px 4px rgba(0,0,0,0.45)",
        }}>{initials}</span>
      )}
    </div>
  );
}
