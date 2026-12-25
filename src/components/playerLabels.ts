export function playerToggleTitle(playing: boolean): "Play" | "Pause" {
  return playing ? "Pause" : "Play";
}

export function playerMetaLabel(key: string, bpm: string): string {
  return `${key || "Unknown Key"} • ${bpm || "--"} BPM`;
}
