import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

const compactCount = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

/** Compact KPI count: 47, 1.2K, 3.4M. */
export function formatCompactCount(n: number): string {
  const v = Math.max(0, Math.round(Number(n) || 0));
  return compactCount.format(v);
}

// Injected at document start by the native WKWebView.
export const inMenuBar = typeof document !== 'undefined' && document.documentElement.classList.contains('asx-menubar');
