import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.map': 'application/json',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export function resolveDashboardDir(): string {
  if (process.env.ASX_DASHBOARD_DIR) return process.env.ASX_DASHBOARD_DIR;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, 'dashboard'),
    path.resolve(process.cwd(), 'dist/dashboard'),
  ];
  return candidates.find((d) => fs.existsSync(path.join(d, 'index.html'))) || candidates[candidates.length - 1];
}

export function readDashboardIndex(dir = resolveDashboardDir()): string {
  const file = path.join(dir, 'index.html');
  return fs.readFileSync(file, 'utf8');
}

export function dashboardAssetPath(urlPath: string, dir = resolveDashboardDir()): string | null {
  let rel = urlPath;
  if (rel === '/' || rel === '/dashboard' || rel === '/dashboard/') rel = '/index.html';
  else rel = rel.replace(/^\/dashboard(?=\/|$)/, '') || '/index.html';
  const decoded = decodeURIComponent(rel);
  const file = path.resolve(dir, '.' + decoded);
  if (!file.startsWith(path.resolve(dir))) return null;
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return null;
  return file;
}

export function contentTypeFor(file: string): string {
  return MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
}

/** Serve the React dashboard SPA and its hashed assets. Returns true if handled. */
export function tryServeDashboard(req: IncomingMessage, res: ServerResponse, urlPath: string): boolean {
  const dir = resolveDashboardDir();
  const isShell = urlPath === '/' || urlPath === '/dashboard' || urlPath === '/dashboard/'
    || urlPath === '/dashboard/admin' || urlPath.startsWith('/dashboard/admin/');
  const isAsset = urlPath.startsWith('/dashboard/') || urlPath.startsWith('/assets/');
  if (!isShell && !isAsset) return false;

  const file = dashboardAssetPath(isShell ? '/index.html' : urlPath, dir);
  if (!file) {
    if (isShell) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('ASX dashboard assets missing. Run npm run build.');
      return true;
    }
    return false;
  }
  const body = fs.readFileSync(file);
  res.writeHead(200, { 'Content-Type': contentTypeFor(file), 'Cache-Control': isShell ? 'no-store' : 'public, max-age=31536000, immutable' });
  res.end(body);
  return true;
}
