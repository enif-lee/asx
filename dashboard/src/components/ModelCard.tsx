import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import type { DashboardModelGroup } from '@/lib/api';

export function ModelCard({
  group,
  onPrefer,
}: {
  group: DashboardModelGroup;
  onPrefer: (modelId: string, provider: string) => void;
}) {
  return (
    <Card className="model-card gap-2 py-2" data-testid="model-card">
      <CardHeader className="px-3">
        <CardTitle className="flex flex-wrap items-baseline gap-2 text-xs font-medium">
          <span className="model-label">{group.label}</span>
          <span className="model-id font-mono text-[10px] font-normal text-muted-foreground">{group.modelId}</span>
        </CardTitle>
      </CardHeader>
      <CardContent className="px-3 pb-2">
        <div className="model-chips flex flex-wrap gap-1.5">
          {group.accounts.map((a) => (
            <Badge
              key={a.virtualId + a.provider}
              variant={a.preferred ? 'default' : 'outline'}
              asChild
            >
              <button
                type="button"
                className={cn('chip cursor-pointer font-mono text-[11px]', a.enabled === false && 'chip-off opacity-40')}
                title={(a.preferred ? 'Preferred · ' : '') + a.virtualId + ' · shift-click to prefer'}
                onClick={(ev) => {
                  if (ev.shiftKey) {
                    onPrefer(group.modelId, a.provider);
                    return;
                  }
                  void navigator.clipboard.writeText(a.virtualId);
                }}
              >
                {a.chipLabel}
              </button>
            </Badge>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
