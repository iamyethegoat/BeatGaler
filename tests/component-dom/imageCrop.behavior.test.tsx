// The cover's crop: what is saved is what the square shows, also where the screen is narrower than the square (a phone).
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("../../src/lib/coverImage", () => ({ COVER_JPEG_QUALITY: 0.9, drawCoverCanvas: () => ({ toDataURL: () => "data:image/jpeg;base64,AA" }) }));
import ImageCropModal from "../../src/components/ImageCropModal";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = ""; });

it.each([300, 340])("crops exactly the square on screen when it measures %i px", async (side) => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(side);
  const onConfirm = vi.fn();
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<ImageCropModal imageSrc="data:image/png;base64,AA" onCancel={() => {}} onConfirm={onConfirm} />));
  const image = document.querySelector("img") as HTMLImageElement;
  Object.defineProperties(image, { naturalWidth: { value: 1200 }, naturalHeight: { value: 600 } });
  await act(async () => { image.dispatchEvent(new Event("load")); });
  // The short side fills the square: the image is drawn at side/600.
  expect(image.style.transform).toContain(`scale(${side / 600})`);
  // A quarter of the square to the left shows what was a quarter of the square further right.
  const pointer = (type: string, x: number) => act(async () => {
    image.parentElement!.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: 0 }));
  });
  await pointer("pointerdown", side);
  await pointer("pointermove", side * 0.75);
  await pointer("pointerup", side * 0.75);
  const apply = Array.from(document.querySelectorAll("button")).find((item) => item.textContent === "Apply crop")!;
  await act(async () => apply.click());
  const crop = onConfirm.mock.calls[0][1];
  expect(crop.x).toBeCloseTo((300 + 150) / 1200, 6);
  expect([crop.y, crop.w, crop.h]).toEqual([0, 0.5, 1]);
  await act(async () => root.unmount());
});

it("keeps the crop on a press outside; Escape cancels it", async () => {
  const onCancel = vi.fn();
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<ImageCropModal imageSrc="data:image/png;base64,AA" onCancel={onCancel} onConfirm={() => {}} />));
  await act(async () => { document.querySelector(".bg-scrim")!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
  expect(onCancel).not.toHaveBeenCalled();
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(onCancel).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount());
});
