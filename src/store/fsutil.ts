import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function ensureDir(dir: string, mode = 0o700): void {
  fs.mkdirSync(dir, { recursive: true, mode });
}

export function atomicWriteText(targetPath: string, content: string, mode = 0o600): void {
  const dir = path.dirname(targetPath);
  ensureDir(dir, 0o700);
  const tmpName = `.${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    try {
      fs.chmodSync(tmpPath, mode);
    } catch {
      // ignore chmod errors on filesystems that don't support POSIX modes
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

export function atomicWriteJson(targetPath: string, data: unknown, mode = 0o600): void {
  atomicWriteText(targetPath, JSON.stringify(data, null, 2) + '\n', mode);
}

export function readJsonSafe<T>(filePath: string): T | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function isSymlink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

export function symlinkPointsTo(linkPath: string, targetPath: string): boolean {
  try {
    if (!fs.lstatSync(linkPath).isSymbolicLink()) return false;
    const resolved = path.resolve(path.dirname(linkPath), fs.readlinkSync(linkPath));
    return resolved === path.resolve(targetPath);
  } catch {
    return false;
  }
}
