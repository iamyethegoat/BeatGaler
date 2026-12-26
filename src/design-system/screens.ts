/** The screen widths at which something changes, in pixels: the last one that still has the narrow shape. A style sheet cannot read
 *  a constant in its `@media`, so there each width is written as it is here; tests/node/styles.test.mjs rejects any other.
 *  Whether the screen is a phone is one question for everybody, asked in lib/phone.ts (`:root[data-phone]` in the styles). */
export const SCREENS = {
  /** The narrowest phones: what does not fit goes. */ smallest: 359,
  /** The same on the Landing's header. */ smallestLanding: 360,
  /** The playbar stops shrinking and scrolls. */ playbar: 503,
  /** A phone. */ phone: 600,
  /** Settings: its places become a strip. */ settings: 640,
  /** The public profile: tags in a second row, a smaller hero. */ profile: 699,
  /** The Landing and the legal texts in one column. */ landing: 720,
  /** BeatGaler's name alone, and buying in two steps. */ narrow: 760,
  /** From the next pixel on a pack and a link are drawn for a computer. */ tablet: 899,
} as const;
