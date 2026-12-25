import { useState } from "react";

const STAR_PATH = "M12 3.2l2.7 5.6 6.1.8-4.4 4.3 1.1 6.1L12 17.1 6.5 20l1.1-6.1-4.4-4.3 6.1-.8z";

/** The system's stars, one button each, for the fields where the rating is set. */
export function StarsInput({ value, onChange }: { value: number; onChange: (value: number) => void }) {
  const [hover, setHover] = useState<number | null>(null);
  const shown = hover ?? value;
  return (
    <span className="bgo-stars" role="group" aria-label="Rating" onMouseLeave={() => setHover(null)}>
      {[1, 2, 3, 4, 5].map((star) => (
        <button type="button" key={star} aria-label={`${star} of 5 stars`} aria-pressed={star <= value} data-star-filled={star <= shown ? "true" : "false"}
          onMouseEnter={() => setHover(star)} onClick={() => onChange(star)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d={STAR_PATH} /></svg></button>
      ))}
    </span>
  );
}
