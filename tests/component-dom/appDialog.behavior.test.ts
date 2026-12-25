// The confirmation dialog: Enter presses the button that has the focus, and a destructive one starts on «Cancel».
import { afterEach, expect, it } from "vitest";
import { appConfirm } from "../../src/lib/dialog";

afterEach(() => { document.body.innerHTML = ""; });
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
const enter = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
const button = (label: string) => [...document.querySelectorAll("button")].find((item) => item.textContent === label)!;

it("Enter confirms a plain question", async () => {
  const answer = appConfirm({ title: "Go?", message: "Go on." });
  await frame();
  expect(document.activeElement).toBe(button("Confirm"));
  enter();
  await expect(answer).resolves.toBe(true);
});

it("Enter never confirms a destructive one by itself: only with the focus on its button", async () => {
  const first = appConfirm({ title: "Delete?", message: "It is gone for good.", confirmLabel: "Delete", danger: true });
  await frame();
  expect(document.activeElement).toBe(button("Cancel"));
  enter();
  await expect(first).resolves.toBe(false);
  const second = appConfirm({ title: "Delete?", message: "It is gone for good.", confirmLabel: "Delete", danger: true });
  await frame();
  button("Delete").focus();
  enter();
  await expect(second).resolves.toBe(true);
});
