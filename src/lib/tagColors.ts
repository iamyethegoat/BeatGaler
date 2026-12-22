// Colores de tags (paleta estilo Apple), persistidos y compartidos entre
// todos los lugares donde se muestran tags (barra de filtro arriba,
// TagPill en BeatCard/Drawer, etc). Mismo patrón que jobStore.ts: un store
// chico fuera de React para que cualquier componente lea/escriba sin
// prop drilling.
import { useEffect, useState } from "react";
import { SYSTEM_TAG_COLORS } from "./systemTags";

type TagColorMap = Record<string, string>; // tag (lowercase) -> hex

const STORAGE_KEY = "beatvault:tag-colors:v1";

function loadColors(): TagColorMap {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

// BeatGaler's own tags keep their fixed colour, whatever was stored for that name before (systemTags.ts).
const withSystem = (stored: TagColorMap): TagColorMap => ({ ...stored, ...SYSTEM_TAG_COLORS });
let stored: TagColorMap = loadColors();
let colors: TagColorMap = withSystem(stored);
type Listener = (colors: TagColorMap) => void;
let listeners: Listener[] = [];

function persist() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(stored)); } catch { /* ignore */ }
}
function notify() {
  for (const l of listeners) l(colors);
}
function key(tag: string) { return tag.trim().toLowerCase(); }

export function getTagColor(tag: string): string | null {
  return colors[key(tag)] ?? null;
}

// hex === null limpia el color ("Ninguno"). El de un tag del sistema no cambia.
export function setTagColor(tag: string, hex: string | null) {
  if (key(tag) in SYSTEM_TAG_COLORS) return;
  const next = { ...stored };
  if (hex) next[key(tag)] = hex; else delete next[key(tag)];
  stored = next;
  colors = withSystem(stored);
  persist();
  notify();
}

function subscribeTagColors(fn: Listener): () => void {
  listeners = [...listeners, fn];
  fn(colors);
  return () => { listeners = listeners.filter(l => l !== fn); };
}

// Mapa completo — lo usa la barra de filtro para pintar todos los botones.
export function useTagColors(): TagColorMap {
  const [state, setState] = useState<TagColorMap>(colors);
  useEffect(() => subscribeTagColors(setState), []);
  return state;
}

