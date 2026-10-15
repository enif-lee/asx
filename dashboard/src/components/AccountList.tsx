import { useEffect, useRef, useState } from 'react';
import { AccountCard } from '@/components/AccountCard';
import type { TokenWindow, UsageRow } from '@/lib/api';
import { cn } from '@/lib/utils';

type WindowTokens = { '5h'?: TokenWindow; daily?: TokenWindow; weekly?: TokenWindow };

type Drag = {
  name: string;
  startY: number;
  moved: boolean;
  /** Original order, to skip a save when the drop changes nothing. */
  from: string[];
  order: string[];
};

/** Order with `name` placed before the first other card whose middle is below `y`. */
function orderAt(list: HTMLElement | null, order: string[], name: string, y: number): string[] {
  const others = order.filter((n) => n !== name);
  let index = 0;
  for (const el of list?.querySelectorAll<HTMLElement>('[data-account-name]') ?? []) {
    if (el.dataset.accountName === name) continue;
    const r = el.getBoundingClientRect();
    if (y > r.top + r.height / 2) index += 1;
  }
  return [...others.slice(0, index), name, ...others.slice(index)];
}

export function AccountList({
  rows,
  activeAccounts,
  tokens,
  onReorder,
}: {
  rows: UsageRow[];
  activeAccounts: Set<string>;
  tokens: Record<string, WindowTokens> | null;
  onReorder: (names: string[]) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const onReorderRef = useRef(onReorder);
  onReorderRef.current = onReorder;
  const dragRef = useRef<Drag | null>(null);
  const [drag, setDragState] = useState<Drag | null>(null);

  function setDrag(next: Drag | null) {
    dragRef.current = next;
    setDragState(next);
  }

  useEffect(() => {
    function onMove(ev: PointerEvent) {
      const cur = dragRef.current;
      if (!cur) return;
      if (!cur.moved && Math.abs(ev.clientY - cur.startY) <= 6) return;
      const order = orderAt(listRef.current, cur.order, cur.name, ev.clientY);
      if (!cur.moved || order.join('\n') !== cur.order.join('\n')) setDrag({ ...cur, moved: true, order });
    }

    function onUp() {
      const cur = dragRef.current;
      setDrag(null);
      if (cur?.moved && cur.order.join('\n') !== cur.from.join('\n')) onReorderRef.current(cur.order);
    }

    // Touch scrolling cancels the pointer; that is a scroll, not a drop.
    function onCancel() {
      setDrag(null);
    }

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
    };
  }, []);

  const byName = new Map(rows.map((r) => [r.accountName, r]));
  const shown = drag?.moved
    ? drag.order.map((n) => byName.get(n)).filter((r): r is UsageRow => !!r)
    : rows;

  return (
    <div ref={listRef} className={cn('flex flex-col gap-1.5', drag?.moved && 'cursor-grabbing select-none')}>
      {shown.map((row) => (
        <div
          key={row.accountName}
          data-account-name={row.accountName}
          className={cn('cursor-grab', drag?.moved && drag.name === row.accountName && 'opacity-50')}
          onPointerDown={(ev) => {
            if (ev.button !== 0 || (ev.target as HTMLElement).closest('button')) return;
            ev.preventDefault();
            const names = rows.map((r) => r.accountName);
            setDrag({ name: row.accountName, startY: ev.clientY, moved: false, from: names, order: names });
          }}
        >
          <AccountCard row={row} active={activeAccounts.has(row.accountName)} tokens={tokens?.[row.accountName]} />
        </div>
      ))}
    </div>
  );
}
