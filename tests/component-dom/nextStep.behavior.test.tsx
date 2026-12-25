// With one to three beats, the Gallery says what to do next: the folder on a computer; on a phone, the computer, with the address by email.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ can: vi.fn(async () => true), send: vi.fn(async () => {}) }));
vi.mock("../../src/features/auth/accountApi", () => ({ canEmailAppLink: session.can, emailAppLink: session.send }));
import { NextStep, showsNextStep } from "../../src/features/library/catalog/NextStep";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLElement, root: Root;
const notify = vi.fn();
const render = (props: Partial<Parameters<typeof NextStep>[0]>) => act(async () => root.render(<NextStep phone={false} onChooseFolder={null} notify={notify} {...props} />));
const button = () => host.querySelector("button");
beforeEach(() => { host = document.body.appendChild(document.createElement("div")); root = createRoot(host); notify.mockClear(); session.can.mockReset().mockResolvedValue(true); session.send.mockReset().mockResolvedValue(undefined); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("the next step", () => {
  it("shows from one beat to three", () => {
    expect([null, 0, 1, 3, 4].map(showsNextStep)).toEqual([false, false, true, true, false]);
  });

  it("offers the folder on a computer, and nothing where a folder cannot be chosen", async () => {
    const choose = vi.fn();
    await render({ onChooseFolder: choose });
    act(() => button()!.click());
    expect(choose).toHaveBeenCalledOnce();
    expect(session.can).not.toHaveBeenCalled();
    await render({});
    expect(host.textContent).toBe("");
  });

  it("emails the address once from a phone", async () => {
    await render({ phone: true });
    expect(host.textContent).toContain("on your computer");
    await act(async () => button()!.click());
    expect(session.send).toHaveBeenCalledOnce();
    expect(button()).toBeNull();
    expect(host.querySelector("[role=status]")!.textContent).toContain("Sent");
  });

  it("has no button when the account cannot get the email", async () => {
    session.can.mockResolvedValue(false);
    await render({ phone: true });
    expect(host.textContent).toContain("on your computer");
    expect(button()).toBeNull();
  });

  it("says why it was not sent and lets the person try again", async () => {
    session.send.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "AUTH_RATE_LIMITED" })).mockRejectedValueOnce(new Error("x"));
    await render({ phone: true });
    await act(async () => button()!.click());
    expect(notify.mock.lastCall![0]).toMatchObject({ tone: "error", text: expect.stringContaining("already") });
    await act(async () => button()!.click());
    expect(notify.mock.lastCall![0].text).toContain("Try again later");
    expect(button()!.disabled).toBe(false);
  });
});
