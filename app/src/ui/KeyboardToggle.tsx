// Android: "hardware keyboard" mode. When on, text fields (the terminal,
// the editor, inputs) get inputmode="none", so Android does not open the
// on-screen keyboard, and the window is marked as not using one (KeyboardPlugin.kt);
// a Bluetooth keyboard or scrcpy still types as usual.
// The choice is remembered on the device.
import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { IS_ANDROID } from '../term/manager';
import { IconKeyboard, IconKeyboardOff } from './icons';

const KEY = 'ct2.hardwareKeyboard';
const EDITABLE = 'textarea, input:not([type]), input[type=text], input[type=search], input[type=password], input[type=number], input[type=email], input[type=url], [contenteditable=""], [contenteditable=true]';

let on = IS_ANDROID && localStorage.getItem(KEY) === '1';
const listeners = new Set<(v: boolean) => void>();
let observer: MutationObserver | null = null;

function mark(el: Element) {
  if (on) {
    if (!el.hasAttribute('data-ct-im')) el.setAttribute('data-ct-im', el.getAttribute('inputmode') ?? '');
    el.setAttribute('inputmode', 'none');
  } else if (el.hasAttribute('data-ct-im')) {
    const prev = el.getAttribute('data-ct-im');
    if (prev) el.setAttribute('inputmode', prev);
    else el.removeAttribute('inputmode');
    el.removeAttribute('data-ct-im');
  }
}

function sweep(root: ParentNode) {
  root.querySelectorAll(on ? EDITABLE : '[data-ct-im]').forEach(mark);
}

function apply() {
  // Android side: the window stops using the on-screen keyboard altogether
  // (inputmode alone still lets the WebView open it on the first key press).
  if (IS_ANDROID) invoke('ct_hardware_keyboard', { on }).catch(() => {});
  sweep(document);
  if (on && !observer) {
    observer = new MutationObserver((muts) => {
      for (const m of muts)
        m.addedNodes.forEach((n) => {
          if (!(n instanceof Element)) return;
          if (n.matches(EDITABLE)) mark(n);
          sweep(n);
        });
    });
    observer.observe(document.body, { childList: true, subtree: true });
  } else if (!on && observer) {
    observer.disconnect();
    observer = null;
  }
  // Re-focus so the change takes effect now: hides the keyboard, or brings it back.
  const a = document.activeElement;
  if (a instanceof HTMLElement && a.matches(EDITABLE)) {
    a.blur();
    setTimeout(() => a.focus({ preventScroll: true }), 30);
  }
}

if (on) {
  if (document.body) apply();
  else addEventListener('DOMContentLoaded', apply, { once: true });
}

export function setHardwareKeyboard(v: boolean) {
  on = v;
  localStorage.setItem(KEY, v ? '1' : '0');
  apply();
  listeners.forEach((l) => l(v));
}

export function KeyboardToggle() {
  const [v, setV] = useState(on);
  useEffect(() => {
    listeners.add(setV);
    return () => void listeners.delete(setV);
  }, []);
  if (!IS_ANDROID) return null;
  return (
    <button
      className={`iconbtn ${v ? 'on' : ''}`}
      aria-pressed={v}
      title={v ? 'Hardware keyboard: the on-screen keyboard stays hidden. Tap to show it again.' : 'On-screen keyboard shows when typing. Tap to use a hardware keyboard only.'}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => setHardwareKeyboard(!v)}
    >
      {v ? <IconKeyboardOff /> : <IconKeyboard />}
    </button>
  );
}
