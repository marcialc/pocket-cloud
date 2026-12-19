import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

type Entry = { el: HTMLElement; onEscape: { current: (() => void) | undefined } };

/** Open dialogs, topmost last. */
const stack: Entry[] = [];

const FOCUSABLE =
  'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable="true"]';

function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) =>
      el.tabIndex >= 0 &&
      !(el as HTMLButtonElement).disabled &&
      !el.hidden &&
      !el.closest("[hidden], [inert]") &&
      (el.getClientRects().length > 0 || el === document.activeElement),
  );
}

// One listener for every open dialog: it picks the top one once per event. With a listener per
// dialog, React can unmount the top dialog between listeners and the one below would close too.
function onKeyDown(e: KeyboardEvent) {
  const top = stack[stack.length - 1];
  if (!top || e.defaultPrevented) return;
  if (e.key === "Escape") {
    top.onEscape.current?.();
    return;
  }
  if (e.key !== "Tab") return;
  const items = focusables(top.el);
  if (items.length === 0) {
    e.preventDefault();
    top.el.focus();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  if (!active || !top.el.contains(active) || active === top.el) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
  } else if (e.shiftKey && active === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus();
  }
}

/**
 * Modal behaviour for a dialog element (give it tabIndex -1): Escape closes only the topmost open
 * dialog, Tab stays inside it, focus moves in on mount and returns to the opener on unmount.
 */
export function useDialog(ref: RefObject<HTMLElement | null>, onEscape?: () => void): void {
  // Read during the first render: autoFocus moves focus before effects run.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  const escape = useRef(onEscape);
  escape.current = onEscape;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const entry: Entry = { el, onEscape: escape };
    if (!el.contains(document.activeElement)) el.focus({ preventScroll: true });
    if (stack.length === 0) window.addEventListener("keydown", onKeyDown);
    stack.push(entry);
    return () => {
      stack.splice(stack.indexOf(entry), 1);
      if (stack.length === 0) window.removeEventListener("keydown", onKeyDown);
      // Still on the page: only StrictMode re-running the effect, so leave autoFocus where it put the focus.
      if (!el.isConnected && opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [ref, opener]);
}

/** Matches the .backdrop.closing animation length. */
export const EXIT_MS = 150;

/** Plays the exit animation, then calls onClose once. */
export function useExit(onClose: () => void): { closing: boolean; close: () => void } {
  const [closing, setClosing] = useState(false);
  const started = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const close = useCallback(() => {
    if (started.current) return;
    started.current = true;
    setClosing(true);
    timer.current = window.setTimeout(() => latest.current(), EXIT_MS);
  }, []);
  return { closing, close };
}
