import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { truncateUtf8 } from './protocol.mjs';

const ALLOWED_BASELINE_KEYS = new Set(['gitCleanHead', 'fileSha1', 'plannedNew']);

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.code = 'INVALID_PARAMS';
  }
}

function expandHome(p) {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return path.join(homedir(), p.slice(2));
  return p;
}

/**
 * Validates that cwd exists, is a directory, and returns its canonical realpath.
 */
export function resolveWorkdir(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    throw new ValidationError('cwd must be a non-empty string');
  }
  const expanded = expandHome(cwd);
  let resolved;
  try {
    resolved = realpathSync(expanded);
  } catch (err) {
    throw new ValidationError(`Invalid cwd ${JSON.stringify(cwd)}: ${err.message}`);
  }
  const st = statSync(resolved);
  if (!st.isDirectory()) {
    throw new ValidationError(`cwd is not a directory: ${resolved}`);
  }
  return resolved;
}

function runGit(workdir, args, { encoding = 'utf8' } = {}) {
  return execFileSync('git', ['-C', workdir, ...args], {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding,
    maxBuffer: 16 * 1024 * 1024,
  });
}

export function detectGitWorktree(workdir) {
  try {
    const inside = runGit(workdir, ['rev-parse', '--is-inside-work-tree']).trim();
    return inside === 'true';
  } catch {
    return false;
  }
}

function validateSafeRelpath(relpath, fieldName) {
  if (typeof relpath !== 'string' || !relpath) {
    throw new ValidationError(`${fieldName} path must be a nonempty string`);
  }
  if (path.posix.isAbsolute(relpath) || path.isAbsolute(relpath) || relpath.includes('\\')) {
    throw new ValidationError(`${fieldName} path must be relative POSIX path: ${relpath}`);
  }
  if (relpath.split('/').includes('..')) {
    throw new ValidationError(`${fieldName} path cannot contain '..': ${relpath}`);
  }
  const normalized = path.posix.normalize(relpath);
  const parts = normalized.split('/').filter(Boolean);
  if (normalized === '.' || parts.length === 0) {
    throw new ValidationError(`${fieldName} path cannot be '.': ${relpath}`);
  }
  return parts.join('/');
}

function isWithinDir(baseDir, targetPath) {
  const rel = path.relative(baseDir, targetPath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function resolvePathAllowMissing(targetPath, depth = 0) {
  if (depth > 40) {
    const err = new Error(`Too many levels of symbolic links: ${targetPath}`);
    err.code = 'ELOOP';
    throw err;
  }
  try {
    return realpathSync(targetPath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  const parent = path.dirname(targetPath);
  try {
    const lst = lstatSync(targetPath);
    if (lst.isSymbolicLink()) {
      const linkTarget = readlinkSync(targetPath);
      return resolvePathAllowMissing(path.resolve(parent, linkTarget), depth + 1);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  if (parent === targetPath) return targetPath;
  return path.join(resolvePathAllowMissing(parent, depth), path.basename(targetPath));
}

function ensureWithinWorkdir(workdir, relpath, fieldName) {
  const workdirResolved = realpathSync(workdir);
  const parts = relpath.split('/');
  let current = workdirResolved;

  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    try {
      const lst = lstatSync(current);
      if (lst.isSymbolicLink()) {
        const resolvedParent = resolvePathAllowMissing(current);
        if (!isWithinDir(workdirResolved, resolvedParent)) {
          throw new ValidationError(`${fieldName} parent symlink escapes workdir: ${relpath}`);
        }
        current = resolvedParent;
      }
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
  }

  const target = path.join(current, parts[parts.length - 1]);
  const parentDir = path.dirname(target);
  const resolvedParent = resolvePathAllowMissing(parentDir);
  if (!isWithinDir(workdirResolved, resolvedParent)) {
    throw new ValidationError(`${fieldName} escapes workdir: ${relpath}`);
  }
  return target;
}

function computeSha1(filePath) {
  const hash = createHash('sha1');
  const fd = openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(65536);
  try {
    while (true) {
      const bytesRead = readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * Validates the 3-key baseline contract (gitCleanHead, fileSha1, plannedNew).
 */
export function verifyBaseline(baseline, workdir, inGit) {
  if (baseline === undefined || baseline === null) return;
  if (typeof baseline !== 'object' || Array.isArray(baseline)) {
    throw new ValidationError('baseline must be a JSON object');
  }
  const unknownKeys = Object.keys(baseline).filter((k) => !ALLOWED_BASELINE_KEYS.has(k));
  if (unknownKeys.length > 0) {
    throw new ValidationError(`unknown baseline keys: ${unknownKeys.sort().join(', ')}`);
  }

  if ('gitCleanHead' in baseline) {
    const expectedHead = baseline.gitCleanHead;
    if (typeof expectedHead !== 'string' || !expectedHead) {
      throw new ValidationError('baseline.gitCleanHead must be a nonempty string');
    }
    if (!inGit) {
      throw new ValidationError('baseline.gitCleanHead requires a Git worktree');
    }
    let actualHead;
    try {
      actualHead = runGit(workdir, ['rev-parse', 'HEAD']).trim();
    } catch (err) {
      throw new ValidationError(`baseline.gitCleanHead failed to read HEAD: ${err.message}`);
    }
    if (actualHead !== expectedHead) {
      throw new ValidationError(`baseline.gitCleanHead mismatch: expected ${expectedHead}, got ${actualHead}`);
    }
    const statusOut = runGit(workdir, ['status', '--porcelain']);
    if (statusOut !== '') {
      throw new ValidationError('baseline.gitCleanHead failed: Git worktree is not clean');
    }
  }

  if ('fileSha1' in baseline) {
    const fileSha1 = baseline.fileSha1;
    if (!fileSha1 || typeof fileSha1 !== 'object' || Array.isArray(fileSha1)) {
      throw new ValidationError('baseline.fileSha1 must be an object');
    }
    for (const [rawPath, expectedSha1] of Object.entries(fileSha1)) {
      const relpath = validateSafeRelpath(rawPath, 'baseline.fileSha1');
      if (typeof expectedSha1 !== 'string' || !expectedSha1) {
        throw new ValidationError(`baseline.fileSha1[${relpath}] must be a nonempty string`);
      }
      const target = ensureWithinWorkdir(workdir, relpath, 'baseline.fileSha1');
      let lst;
      try {
        lst = lstatSync(target);
      } catch (err) {
        throw new ValidationError(`baseline.fileSha1 cannot stat ${relpath}: ${err.message}`);
      }
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new ValidationError(`baseline.fileSha1 missing regular file: ${relpath}`);
      }
      const actualSha1 = computeSha1(target);
      if (actualSha1 !== expectedSha1.toLowerCase()) {
        throw new ValidationError(`baseline.fileSha1 mismatch for ${relpath}: expected ${expectedSha1}, got ${actualSha1}`);
      }
    }
  }

  if ('plannedNew' in baseline) {
    const plannedNew = baseline.plannedNew;
    if (!Array.isArray(plannedNew)) {
      throw new ValidationError('baseline.plannedNew must be an array');
    }
    for (const rawPath of plannedNew) {
      const relpath = validateSafeRelpath(rawPath, 'baseline.plannedNew');
      const target = ensureWithinWorkdir(workdir, relpath, 'baseline.plannedNew');
      let exists = false;
      try {
        lstatSync(target);
        exists = true;
      } catch (err) {
        if (err.code !== 'ENOENT') {
          throw new ValidationError(`baseline.plannedNew cannot check ${relpath}: ${err.message}`);
        }
      }
      if (exists) {
        throw new ValidationError(`baseline.plannedNew already exists: ${relpath}`);
      }
    }
  }
}

export function collectDiffStat(workdir, inGit, maxBytes = 16384) {
  if (!inGit) return '';
  try {
    const out = runGit(workdir, ['diff', 'HEAD', '--stat', '--no-ext-diff', '--no-textconv']);
    return truncateUtf8(out.trimEnd(), maxBytes);
  } catch {
    return '';
  }
}
