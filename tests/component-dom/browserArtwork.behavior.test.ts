// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  PINTEREST_CLOSEUP_IMAGE_TYPE,
  captureArtworkSourcesFromDataTransfer,
  internetImageUrlFromDataTransfer,
  isDirectInternetArtworkUrl,
} from "../../src/features/dragdrop/browserArtwork";

function transfer(data: Record<string, string>, items: Array<{ type: string; value: string }> = []): DataTransfer {
  return {
    getData: (type: string) => data[type] ?? "",
    files: [],
    types: Object.keys(data),
    items: items.map(item => ({
      kind: "string",
      type: item.type,
      getAsString: (cb: (raw: string) => void) => cb(item.value),
    })),
  } as unknown as DataTransfer;
}

describe("browser artwork drops (Pinterest / external image isolation)", () => {
  it("recognises the Pinterest CDN host without an image extension, and rejects look-alike hosts", () => {
    expect(isDirectInternetArtworkUrl("https://i.pinimg.com/736x/ab/cd/ef")).toBe(true);
    expect(isDirectInternetArtworkUrl("https://img.pinimg.com/x")).toBe(true);
    expect(isDirectInternetArtworkUrl("https://pinimg.com.evil.test/x")).toBe(false);
    expect(isDirectInternetArtworkUrl("https://example.test/page")).toBe(false);
  });

  it("reads the Pinterest custom MIME payload (bare URL and JSON) as a remote artwork source", async () => {
    expect(PINTEREST_CLOSEUP_IMAGE_TYPE).toBe("application/x-pinterest-closeup-image");
    const bare = transfer({ [PINTEREST_CLOSEUP_IMAGE_TYPE]: "https://i.pinimg.com/originals/aa/bb.jpg" });
    expect(internetImageUrlFromDataTransfer(bare)).toBe("https://i.pinimg.com/originals/aa/bb.jpg");
    const json = transfer({}, [{ type: PINTEREST_CLOSEUP_IMAGE_TYPE, value: JSON.stringify({ image: { url: "https://i.pinimg.com/736x/cc/dd" } }) }]);
    expect(await captureArtworkSourcesFromDataTransfer(json)).toEqual([{ kind: "remote", url: "https://i.pinimg.com/736x/cc/dd" }]);
  });
});
