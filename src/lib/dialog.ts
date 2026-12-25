import { sanitizeUserVisibleText } from "./userVisibleError";
import "../design-system/tokens.css";
import "../design-system/system.css";
import "../components/objects.css";

type ConfirmOptions = {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
};

type AlertOptions = {
  title?: string;
  message: string;
  buttonLabel?: string;
  danger?: boolean;
};

let activeDialogCleanup: (() => void) | null = null;

const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

/** A design-system button (system.css: .bg-btn). `confirm` is the red one for destructive confirmations. */
function makeButton(label: string, variant: "normal" | "primary" | "confirm"): HTMLButtonElement {
  const button = element("button", "bg-btn", label);
  button.type = "button";
  if (variant !== "normal") button.dataset.variant = variant;
  return button;
}

/** The dialog is a small glass object of the design system over its scrim (objects.css: .bgo-layer[data-kind="dialog"]). */
function createShell(title: string, message: string) {
  // Only one application dialog can be active at once.
  activeDialogCleanup?.();

  const overlay = element("div", "bg-root bgo-layer");
  overlay.dataset.kind = "dialog";
  overlay.setAttribute("data-beatgaler-dialog", "true");
  const scrim = element("div", "bg-scrim");
  const panel = element("div", "bg-object");
  panel.dataset.size = "small";
  panel.setAttribute("role", "alertdialog");
  panel.setAttribute("aria-modal", "true");
  panel.setAttribute("aria-label", title);
  const footer = element("div", "bgo-foot");

  panel.append(element("h2", "bg-object-title", title), element("p", "bgo-text", message), footer);
  scrim.append(panel);
  overlay.append(scrim);
  document.body.append(overlay);

  return { overlay, scrim, footer };
}

export function appConfirm(options: ConfirmOptions): Promise<boolean> {
  return new Promise(resolve => {
    const { overlay, scrim, footer } = createShell(options.title, options.message);
    let settled = false;

    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      window.removeEventListener("keydown", onKeyDown, true);
      overlay.remove();
      if (activeDialogCleanup === cleanup) activeDialogCleanup = null;
      resolve(value);
    };

    const cleanup = () => finish(false);
    activeDialogCleanup = cleanup;

    const cancel = makeButton(options.cancelLabel ?? "Cancel", "normal");
    const confirm = makeButton(options.confirmLabel ?? "Confirm", options.danger ? "confirm" : "primary");

    const start = options.danger ? cancel : confirm;

    cancel.onclick = () => finish(false);
    confirm.onclick = () => finish(true);

    scrim.onpointerdown = e => {
      if (e.target === scrim) finish(false);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        finish(false);
      } else if (e.key === "Enter") {
        // Enter is the focused button's; without focus, the one it starts on.
        e.preventDefault();
        e.stopPropagation();
        const focused = document.activeElement;
        finish((focused === cancel || focused === confirm ? focused : start) === confirm);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);

    footer.append(cancel, confirm);
    requestAnimationFrame(() => start.focus());
  });
}

export function appAlert(options: AlertOptions | string): Promise<void> {
  const normalized: AlertOptions =
    typeof options === "string" ? { message: options } : options;

  return new Promise(resolve => {
    const { overlay, scrim, footer } = createShell(
      normalized.title ?? (normalized.danger ? "Something went wrong" : "Beat Galer"),
      sanitizeUserVisibleText(normalized.message, "Something went wrong.")
    );
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      window.removeEventListener("keydown", onKeyDown, true);
      overlay.remove();
      if (activeDialogCleanup === cleanup) activeDialogCleanup = null;
      resolve();
    };

    const cleanup = () => finish();
    activeDialogCleanup = cleanup;

    const ok = makeButton(normalized.buttonLabel ?? "OK", "primary");
    ok.onclick = finish;

    scrim.onpointerdown = e => {
      if (e.target === scrim) finish();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        finish();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);

    footer.append(ok);
    requestAnimationFrame(() => ok.focus());
  });
}
