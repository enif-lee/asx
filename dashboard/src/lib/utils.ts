import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** Compact KPI count: 47, 1.2K, 3.4M. */
export function formatCompactCount(n: number): string {
  const v = Math.max(0, Math.round(Number(n) || 0));
  return new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(v);
}
