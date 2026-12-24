// What a buyer must know about a beat with samples that are not cleared: before paying, and on the order ever after.
import type { Samples } from "./licenses";
import "./samplesNote.css";

export const SamplesNote = ({ samples }: { samples: Samples }) => samples && <p className="bgs-samples">
  <b>Contains uncleared samples.</b> Clear them before you release your song on Spotify or anywhere else.{samples.which && <span>Samples: {samples.which}</span>}
</p>;
