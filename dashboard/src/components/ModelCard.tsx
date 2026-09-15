import { cn } from '@/lib/utils';
import { Switch } from '@/components/ui/switch';
import type { DashboardModelGroup } from '@/lib/api';

export function ModelCard({
  group,
  onToggle,
  onPrefer,
  onEnabledChange,
}: {
  group: DashboardModelGroup;
  onToggle: (modelId: string, provider: string, family?: string) => void;
  onPrefer: (modelId: string, provider: string) => void;
  onEnabledChange: (modelId: string, enabled: boolean) => void;
}) {
  const on = group.enabled !== false;
  return (
    <div className="model-card compact-row" data-testid="model-card" data-enabled={on ? 'true' : 'false'}>
      <div className="mb-2 flex items-start justify-between gap-2">
        <div className={cn('flex min-w-0 flex-wrap items-baseline gap-2', !on && 'opacity-40')}>
          <span className="model-label text-xs font-medium text-[#f0f0f0]">{group.label}</span>
          <span className="model-id font-mono text-[10px] text-[#9a9a9a]">{group.modelId}</span>
        </div>
        <Switch
          className="mt-0.5 shrink-0"
          checked={on}
          onCheckedChange={(checked) => onEnabledChange(group.modelId, checked)}
          aria-label={`Enable ${group.label}`}
          data-testid="model-enabled"
        />
      </div>
      <div className={cn('model-chips flex flex-wrap gap-1.5', !on && 'opacity-40')}>
        {group.accounts.map((a) => (
          <button
            key={a.virtualId + a.provider}
            type="button"
            className={cn(
              'chip cursor-pointer rounded-full border px-2 py-px font-mono text-[11px]',
              a.preferred
                ? 'border-primary bg-primary text-white'
                : 'border-primary bg-[#152238] text-[#60a5fa] hover:bg-primary hover:text-white',
              a.enabled === false && 'chip-off opacity-40',
            )}
            title={(a.preferred ? 'Preferred · ' : '') + a.virtualId + ' · click to toggle · shift-click to prefer'}
            aria-pressed={a.enabled !== false}
            onClick={(ev) => {
              if (ev.shiftKey) {
                onPrefer(group.modelId, a.provider);
                return;
              }
              onToggle(group.modelId, a.provider, group.family);
            }}
          >
            {a.chipLabel}
          </button>
        ))}
      </div>
    </div>
  );
}
