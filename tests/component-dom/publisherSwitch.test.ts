// @vitest-environment jsdom
// O2-5: en un teléfono el Publisher no se abre; la galería dice que está disponible en un ordenador.
import { afterEach, expect, it, vi } from "vitest";
import { publisherFitsScreen } from "../../src/features/publishing/publisherSwitch";
import { stubPhoneMedia } from "./phoneMedia";

afterEach(() => vi.unstubAllGlobals());

it("cabe en una pantalla ancha y no en la de un teléfono", () => {
  expect(publisherFitsScreen()).toBe(true); // a browser without matchMedia
  stubPhoneMedia({ phone: false }); expect(publisherFitsScreen()).toBe(true);
  stubPhoneMedia({ phone: true }); expect(publisherFitsScreen()).toBe(false);
});
