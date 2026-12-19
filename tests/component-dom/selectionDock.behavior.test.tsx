// @vitest-environment jsdom
// The selection bar sends the selection to the Publisher, like the card menu does; a build without Publisher has no such button.
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SelectionDock } from "../../src/features/library/shell/SelectionDock";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const noop = () => undefined;
const upload = () => [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === "Upload to YouTube") ?? null;
const mount = (props: Partial<React.ComponentProps<typeof SelectionDock>>) =>
  act(() => root.render(<SelectionDock count={2} status="active" onSelectAll={noop} onEdit={noop} onTrash={noop} {...props} />));

describe("SelectionDock · Upload to YouTube", () => {
  it("sends the selection to the Publisher", () => {
    const onUpload = vi.fn();
    mount({ onUpload });
    act(() => upload()!.click());
    expect(onUpload).toHaveBeenCalledTimes(1);
  });

  it("waits, like the other actions, until there is an active selection", () => {
    const onUpload = vi.fn();
    mount({ onUpload, count: 0 });
    expect(upload()!.disabled).toBe(true);
    mount({ onUpload, status: "creating" });
    expect(upload()!.disabled).toBe(true);
  });

  it("is not shown by a build without Publisher", () => {
    mount({});
    expect(upload()).toBeNull();
    expect([...host.querySelectorAll("button")].map((b) => b.textContent?.trim())).toContain("Edit");
  });
});
