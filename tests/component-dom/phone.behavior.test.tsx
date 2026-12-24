// @vitest-environment jsdom
// One rule decides «phone»: React follows the screen, the root carries the mark the styles read, and what a phone cannot do (the
// Publisher) is refused there.
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { mount, stubPhoneMedia } from "./phoneMedia";

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); document.documentElement.removeAttribute("data-phone"); });

/** A fresh copy of the module (it marks the root when it loads) and a component that says what `usePhone` answers. */
async function load() {
  const phone = await import("../../src/lib/phone");
  const Probe = () => <p>{phone.usePhone() ? "phone" : "desktop"}</p>;
  return { ...phone, said: () => mount(<Probe />).host.textContent };
}
const marked = () => document.documentElement.hasAttribute("data-phone");

it("sin matchMedia (jsdom) es escritorio", async () => {
  const { isPhone, said } = await load();
  expect(said()).toBe("desktop");
  expect(isPhone()).toBe(false);
  expect(marked()).toBe(false);
});

it("usePhone y la marca de la raíz siguen a la pantalla", async () => {
  const media = stubPhoneMedia({ phone: false });
  const { usePhone } = await load();
  const Probe = () => <p>{usePhone() ? "phone" : "desktop"}</p>;
  const { host } = mount(<Probe />);
  expect(host.textContent).toBe("desktop");
  expect(marked()).toBe(false);
  act(() => media.setPhone(true));
  expect(host.textContent).toBe("phone");
  expect(marked()).toBe(true);
  act(() => media.setPhone(false));
  expect(host.textContent).toBe("desktop");
  expect(marked()).toBe(false);
});

it("un teléfono lo es desde la primera pintura, sin pedir nada al dispositivo ni a la dirección", async () => {
  stubPhoneMedia({ phone: true });
  expect((await load()).said()).toBe("phone");
  expect(marked()).toBe(true);
});

it("el Publisher se rechaza en un teléfono", async () => {
  const media = stubPhoneMedia({ phone: true });
  const { publisherFitsScreen } = await import("../../src/features/publishing/publisherSwitch");
  expect(publisherFitsScreen()).toBe(false);
  media.setPhone(false);
  expect(publisherFitsScreen()).toBe(true);
});
