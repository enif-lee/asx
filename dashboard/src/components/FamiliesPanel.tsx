import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import type { RoutePriorityPolicy } from '@/lib/api';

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
  function move(family: string, index: number, dir: number) {
    const fam = families[family];
    if (!fam) return;
    const j = index + dir;
    if (j < 0 || j >= fam.backends.length) return;
    const backends = fam.backends.slice();
    const tmp = backends[index];
    backends[index] = backends[j];
    backends[j] = tmp;
    onChange({ ...policy, families: { ...families, [family]: { ...fam, backends } } });
  }
  return (
    <Card className="prio-panel mb-2 py-2" data-testid="prio-panel">
      <CardContent className="px-3">
        <p className="mb-2 text-[10px] text-muted-foreground">
          Order is left-to-right preferred. Click a name to enable/disable. Arrows reorder. Shift-click a model chip to pin that backend for the model.
        </p>
        {Object.keys(families).map((key) => {
          const fam = families[key];
          return (
            <div key={key} className="mb-1.5 flex flex-wrap items-start gap-2">
              <label className="flex w-16 items-center gap-1 pt-1 text-[11px] text-muted-foreground">
                <Switch
                  checked={fam.enabled !== false}
                  onCheckedChange={(checked) => {
                    onChange({ ...policy, families: { ...families, [key]: { ...fam, enabled: checked } } });
                  }}
                />
                <span>{familyLabels[key] || key}</span>
              </label>
              <div className="flex flex-1 flex-wrap gap-1">
                {(fam.backends || []).map((b, i) => (
                  <span
                    key={b.id}
                    className={cn(
                      'inline-flex items-center gap-0.5 rounded-full border border-border bg-secondary px-1 py-0.5',
                      b.enabled === false && 'opacity-40',
                    )}
                  >
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="h-5 px-1.5 font-mono text-[10px]"
                      title={b.enabled === false ? 'Enable' : 'Disable'}
                      onClick={() => {
                        const backends = fam.backends.map((x, idx) => idx === i ? { ...x, enabled: x.enabled === false } : x);
                        onChange({ ...policy, families: { ...families, [key]: { ...fam, backends } } });
                      }}
                    >
                      {b.id}
                    </Button>
                    <Button type="button" variant="ghost" size="xs" className="h-5 px-1" onClick={() => move(key, i, -1)}>↑</Button>
                    <Button type="button" variant="ghost" size="xs" className="h-5 px-1" onClick={() => move(key, i, 1)}>↓</Button>
                  </span>
                ))}
              </div>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
