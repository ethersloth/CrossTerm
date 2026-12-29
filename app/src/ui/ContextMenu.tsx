// A small right-click menu. openMenu() from any handler; <ContextMenuHost/> draws it.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

export type MenuItem = { label: string; onClick: () => void; disabled?: boolean; danger?: boolean; hint?: string; icon?: React.ReactNode } | 'sep' | { header: string };

let show: ((m: { x: number; y: number; items: MenuItem[] } | null) => void) | null = null;

export function openMenu(e: React.MouseEvent, items: MenuItem[]) {
  e.preventDefault();
  e.stopPropagation();
  show?.({ x: e.clientX, y: e.clientY, items });
}

/** Opens a menu at a point (a second menu chosen from the first, or below a button). */
export function openMenuAt(x: number, y: number, items: MenuItem[]) {
  // After the current click finishes closing the first menu.
  setTimeout(() => show?.({ x, y, items }), 0);
}

/** Opens a menu below a button that was clicked. */
export function openMenuBelow(e: React.MouseEvent, items: MenuItem[]) {
  e.preventDefault();
  e.stopPropagation();
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  show?.({ x: r.left, y: r.bottom + 2, items });
}

export function ContextMenuHost() {
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  useEffect(() => {
    show = setMenu;
    return () => {
      show = null;
    };
  }, []);
  useLayoutEffect(() => {
    if (!menu || !box.current) return;
    const r = box.current.getBoundingClientRect();
    setPos({ x: Math.min(menu.x, innerWidth - r.width - 4), y: Math.min(menu.y, innerHeight - r.height - 4) });
    box.current.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
  }, [menu]);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const b = [...(box.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
        const i = b.indexOf(document.activeElement as HTMLButtonElement);
        b[(i + (e.key === 'ArrowDown' ? 1 : b.length - 1)) % b.length]?.focus();
      }
    };
    const down = (e: MouseEvent) => !box.current?.contains(e.target as Node) && close();
    window.addEventListener('mousedown', down, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('mousedown', down, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', close);
    };
  }, [menu]);
  if (!menu) return null;
  return (
    <div className="ctx-menu" ref={box} role="menu" style={{ left: pos.x || menu.x, top: pos.y || menu.y }} onContextMenu={(e) => e.preventDefault()}>
      {menu.items.map((it, i) =>
        it === 'sep' ? (
          <div key={i} className="ctx-sep" role="separator" />
        ) : 'header' in it ? (
          <div key={i} className="ctx-head">{it.header}</div>
        ) : (
          <button key={i} role="menuitem" className={`${it.danger ? 'danger' : ''} ${it.icon ? 'has-icon' : ''}`} disabled={it.disabled} title={it.hint} onClick={() => { setMenu(null); it.onClick(); }}>
            {it.icon && <span className="ctx-icon" aria-hidden="true">{it.icon}</span>}
            {it.label}
          </button>
        ),
      )}
    </div>
  );
}
