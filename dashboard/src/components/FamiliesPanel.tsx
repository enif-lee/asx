import { useEffect, useRef, useState } from 'react';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import type { RoutePriorityPolicy } from '@/lib/api';
import { insertBackendAt } from '@/lib/priority';

type Drag = {
  family: string;
  id: string;
  insert: number;
  label: string;
  disabled: boolean;
  ox: number;
  oy: number;
  w: number;
  h: number;
  startX: number;
  startY: number;
  moved: boolean;
};

function insertIndexAt(family: string, x: number, y: number): number | null {
  const others = [...document.querySelectorAll<HTMLElement>(`[data-family="${family}"][data-real-chip]`)];
  if (!others.length) return 0;
  const row = others.filter((el) => {
    const r = el.getBoundingClientRect();
    return y >= r.top && y <= r.bottom;
  });
  if (!row.length) return null;
  for (const el of row) {
    const r = el.getBoundingClientRect();
    if (x < r.left + r.width / 2) return others.indexOf(el);
  }
  return others.indexOf(row[row.length - 1]) + 1;
}

function placeGhost(el: HTMLElement | null, ev: { clientX: number; clientY: number }, ox: number, oy: number) {
  if (!el) return;
  el.style.left = `${ev.clientX - ox}px`;
  el.style.top = `${ev.clientY - oy}px`;
}

export function FamiliesPanel({
  policy,
  familyLabels,
  onChange,
}: {
  policy: RoutePriorityPolicy;
  familyLabels: Record<string, string>;
  onChange: (next: RoutePriorityPolicy) => void;
}) {
  const families = policy.families || {};
  const policyRef = useRef(policy);
  policyRef.current = policy;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const dragRef = useRef<Drag | null>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const [drag, setDragState] = useState<Drag | null>(null);

  function setDrag(next: Drag | null) {
    dragRef.current = next;
    setDragState(next);
  }

  useEffect(() => {
    function onMove(ev: PointerEvent) {
      const cur = dragRef.current;
      if (!cur) return;
      placeGhost(ghostRef.current, ev, cur.ox, cur.oy);
      const moved = cur.moved || Math.hypot(ev.clientX - cur.startX, ev.clientY - cur.startY) > 6;
      if (!moved) return;
      const insert = insertIndexAt(cur.family, ev.clientX, ev.clientY);
      const nextInsert = insert == null ? cur.insert : insert;
      if (!cur.moved || nextInsert !== cur.insert) setDrag({ ...cur, moved: true, insert: nextInsert });
    }

    function onUp() {
      const cur = dragRef.current;
      setDrag(null);
      if (!cur) return;
      const pol = policyRef.current;
      const fam = pol.families[cur.family as keyof typeof pol.families];
      if (!fam) return;
      if (cur.moved) {
        onChangeRef.current({
          ...pol,
          families: { ...pol.families, [cur.family]: { ...fam, backends: insertBackendAt(fam.backends, cur.id, cur.insert) } },
        });
        return;
      }
      const next = fam.backends.map((x) => x.id === cur.id ? { ...x, enabled: x.enabled === false } : x);
      onChangeRef.current({ ...pol, families: { ...pol.families, [cur.family]: { ...fam, backends: next } } });
    }

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, []);

  return (
    <div className="prio-panel compact-row mb-1.5 select-none" data-testid="prio-panel">
      <p className="mb-1.5 text-[10px] text-muted-foreground">
        Order is left-to-right preferred. Drag to reorder. Click a name to enable/disable.
      </p>
      {Object.keys(families).map((key) => {
        const fam = families[key];
        const backends = drag?.family === key && drag.moved
          ? insertBackendAt(fam.backends, drag.id, drag.insert)
          : fam.backends || [];
        return (
          <div key={key} className="mb-1.5 flex flex-wrap items-start gap-2 last:mb-0">
            <label className="flex w-16 items-center gap-1 pt-0.5 text-[11px] text-muted-foreground">
              <Switch
                checked={fam.enabled !== false}
                onCheckedChange={(checked) => {
                  onChange({ ...policy, families: { ...families, [key]: { ...fam, enabled: checked } } });
                }}
              />
              <span>{familyLabels[key] || key}</span>
            </label>
            <div className="flex flex-1 flex-wrap gap-1">
              {backends.map((b) => {
                const hole = !!(drag?.family === key && drag.moved && drag.id === b.id);
                if (hole) {
                  return (
                    <span
                      key={b.id}
                      aria-hidden
                      className="rounded-full border border-dashed border-primary/40"
                      style={{ width: drag.w, height: drag.h }}
                    />
                  );
                }
                return (
                  <span
                    key={b.id}
                    role="button"
                    tabIndex={0}
                    data-family={key}
                    data-backend={b.id}
                    data-real-chip=""
                    data-testid="family-chip"
                    className={cn(
                      'chip cursor-grab touch-none rounded-full border border-border bg-secondary px-2 py-0.5 font-mono text-[10px] outline-none',
                      b.enabled === false && 'opacity-40',
                    )}
                    title={b.enabled === false ? 'Enable' : 'Disable · drag to reorder'}
                    onPointerDown={(ev) => {
                      if (ev.button !== 0) return;
                      ev.preventDefault();
                      const box = ev.currentTarget.getBoundingClientRect();
                      const insert = (fam.backends || []).findIndex((x) => x.id === b.id);
                      const next: Drag = {
                        family: key,
                        id: b.id,
                        insert: insert < 0 ? 0 : insert,
                        label: b.id,
                        disabled: b.enabled === false,
                        ox: ev.clientX - box.left,
                        oy: ev.clientY - box.top,
                        w: box.width,
                        h: box.height,
                        startX: ev.clientX,
                        startY: ev.clientY,
                        moved: false,
                      };
                      setDrag(next);
                      queueMicrotask(() => placeGhost(ghostRef.current, ev, next.ox, next.oy));
                    }}
                    onKeyDown={(ev) => {
                      if (ev.key !== 'Enter' && ev.key !== ' ') return;
                      ev.preventDefault();
                      const next = fam.backends.map((x) => x.id === b.id ? { ...x, enabled: x.enabled === false } : x);
                      onChange({ ...policy, families: { ...families, [key]: { ...fam, backends: next } } });
                    }}
                  >
                    {b.id}
                  </span>
                );
              })}
            </div>
          </div>
        );
      })}
      {drag ? (
        <div
          ref={ghostRef}
          className={cn(
            'pointer-events-none fixed z-50 flex items-center justify-center rounded-full border border-primary bg-[#152238] font-mono text-[10px] text-[#60a5fa] shadow-md',
            !drag.moved && 'invisible',
            drag.disabled && 'opacity-40',
          )}
          style={{ left: 0, top: 0, width: drag.w, height: drag.h, boxSizing: 'border-box' }}
        >
          {drag.label}
        </div>
      ) : null}
    </div>
  );
}
