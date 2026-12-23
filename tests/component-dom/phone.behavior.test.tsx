// @vitest-environment jsdom
// F0: one rule decides «phone». React follows the screen, the root carries the mark the styles read, and until F7 the phone
// presentation stays behind its switch — while what a phone cannot do (the Publisher) is refused with or without it.
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { mount, stubPhoneMedia } from "./phoneMedia";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.resetModules(); localStorage.clear(); document.documentElement.removeAttribute("data-phone"); });

/** A fresh copy of the module (it reads the switch and marks the root when it loads) and a component that says what `usePhone` answers. */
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

it("fuera de desarrollo el interruptor oculta la presentación de teléfono, salvo en el dispositivo que la pidió", async () => {
  vi.stubEnv("DEV", false);
  stubPhoneMedia({ phone: true });
  const hidden = await load();
  expect(hidden.said()).toBe("desktop");
  expect(marked()).toBe(false);
  expect(hidden.isPhone()).toBe(true); // the screen is still a phone's

  localStorage.setItem("beatgaler:phone-ui", "1");
  vi.resetModules();
  expect((await load()).said()).toBe("phone");
  expect(marked()).toBe(true);
});

it("?phone-ui=1 enciende el interruptor en ese dispositivo, ?phone-ui=0 lo apaga, y la dirección queda limpia", async () => {
  vi.stubEnv("DEV", false);
  stubPhoneMedia({ phone: true });
  history.replaceState(null, "", "/library?folder=f1&phone-ui=1#top");
  expect((await load()).said()).toBe("phone");
  expect(location.pathname + location.search + location.hash).toBe("/library?folder=f1#top");

  // It stays on for the visits that follow, until it is turned off the same way.
  vi.resetModules();
  expect((await load()).said()).toBe("phone");
  history.replaceState(null, "", "/?phone-ui=0");
  vi.resetModules();
  expect((await load()).said()).toBe("desktop");
  expect(location.pathname + location.search).toBe("/");
  expect(localStorage.getItem("beatgaler:phone-ui")).toBeNull();
});

it("el Publisher se rechaza en un teléfono también con el interruptor apagado", async () => {
  vi.stubEnv("DEV", false);
  const media = stubPhoneMedia({ phone: true });
  const { publisherFitsScreen } = await import("../../src/features/publishing/publisherSwitch");
  expect(publisherFitsScreen()).toBe(false);
  media.setPhone(false);
  expect(publisherFitsScreen()).toBe(true);
});
