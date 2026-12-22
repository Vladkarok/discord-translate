/**
 * Runs scripts/backup-sqlite.sh and scripts/restore-sqlite.sh for real, with
 * a fake docker in front on PATH. The "volume" is a temporary directory.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const scripts = fileURLToPath(new URL('../../scripts', import.meta.url));
const shims = fileURLToPath(new URL('./shims/sqlite', import.meta.url));

let sandbox: string;
let volume: string;
let backups: string;

const read = (path: string): string => readFileSync(path, 'utf8');

interface Result {
  readonly status: number | null;
  readonly output: string;
}

const run = (script: string, archive: string, mode = 'ok', input = ''): Result => {
  const result = spawnSync('bash', [join(scripts, script), archive], {
    cwd: sandbox,
    encoding: 'utf8',
    timeout: 50_000,
    input,
    env: {
      PATH: `${shims}${delimiter}${process.env['PATH'] ?? ''}`,
      FAKE_STATE: sandbox,
      FAKE_VOLUME: volume,
      FAKE_MODE: mode,
      DT_VOLUME_NAME: 'test-volume',
    },
  });
  return { status: result.status, output: result.stdout + result.stderr };
};

/** An archive of `files`, packed the way backup-sqlite.sh does it. */
const makeArchive = (name: string, files: Record<string, string>): string => {
  const source = mkdtempSync(join(sandbox, 'source-'));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(source, path, '..'), { recursive: true });
    writeFileSync(join(source, path), content);
  }
  const archive = join(backups, name);
  execFileSync('tar', ['-czf', archive, '-C', source, '.']);
  return archive;
};

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'dt-sqlite-'));
  volume = join(sandbox, 'volume');
  backups = join(sandbox, 'backups');
  mkdirSync(volume);
  mkdirSync(backups);
  writeFileSync(join(volume, 'bot.sqlite'), 'current database');
  writeFileSync(join(volume, 'bot.sqlite-wal'), 'current wal');
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

describe('scripts/backup-sqlite.sh', { timeout: 60_000 }, () => {
  it('writes an archive that only the owner can read', () => {
    const out = join(sandbox, 'new-dir', 'dt.tgz');
    const { status, output } = run('backup-sqlite.sh', out);
    expect(output).toContain('ok: backed up');
    expect(status).toBe(0);
    const listing = execFileSync('tar', ['-tzf', out], { encoding: 'utf8' }).split('\n');
    expect(listing).toContain('./bot.sqlite');
    expect(listing).toContain('./bot.sqlite-wal');
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(sandbox, 'new-dir'))).toEqual(['dt.tgz']);
  });

  it('updates the target of a symlink', () => {
    const target = join(sandbox, 'elsewhere.tgz');
    const link = join(backups, 'latest.tgz');
    writeFileSync(target, 'good old backup');
    symlinkSync(target, link);
    expect(run('backup-sqlite.sh', link).status).toBe(0);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(read(target)).not.toBe('good old backup');
  });

  it.each(['run-fails', 'run-truncates', 'no-database'])(
    'keeps the existing archive when the new one is bad: %s',
    (mode) => {
      const out = join(backups, 'dt.tgz');
      writeFileSync(out, 'good old backup');
      if (mode === 'no-database') rmSync(join(volume, 'bot.sqlite'));
      const { status, output } = run('backup-sqlite.sh', out, mode);
      expect(status).not.toBe(0);
      expect(output).not.toContain('ok:');
      expect(read(out)).toBe('good old backup');
      expect(readdirSync(backups)).toEqual(['dt.tgz']);
    },
  );
});

describe('scripts/restore-sqlite.sh', { timeout: 60_000 }, () => {
  const expectUntouched = (): void => {
    expect(readdirSync(volume).sort()).toEqual(['bot.sqlite', 'bot.sqlite-wal']);
    expect(read(join(volume, 'bot.sqlite'))).toBe('current database');
    expect(read(join(sandbox, 'calls.log'))).not.toContain('docker run');
  };

  beforeEach(() => {
    writeFileSync(join(sandbox, 'calls.log'), '');
  });

  it('replaces everything in the volume', () => {
    writeFileSync(join(volume, '.hidden'), 'left over');
    const archive = makeArchive('good.tgz', { 'bot.sqlite': 'restored database' });
    const { status, output } = run('restore-sqlite.sh', archive, 'ok', 'yes\n');
    expect(output).toContain('ok: restored');
    expect(status).toBe(0);
    expect(readdirSync(volume)).toEqual(['bot.sqlite']);
    expect(read(join(volume, 'bot.sqlite'))).toBe('restored database');
  });

  it('restores what the backup script wrote', () => {
    const archive = join(backups, 'dt.tgz');
    expect(run('backup-sqlite.sh', archive).status).toBe(0);
    writeFileSync(join(volume, 'bot.sqlite'), 'damaged');
    expect(run('restore-sqlite.sh', archive, 'ok', 'yes\n').status).toBe(0);
    expect(read(join(volume, 'bot.sqlite'))).toBe('current database');
  });

  it('handles a bare file name with a colon, in both directions', () => {
    expect(run('backup-sqlite.sh', 'dt-10:00.tgz').status).toBe(0);
    writeFileSync(join(volume, 'bot.sqlite'), 'damaged');
    expect(run('restore-sqlite.sh', 'dt-10:00.tgz', 'ok', 'yes\n').status).toBe(0);
    expect(read(join(volume, 'bot.sqlite'))).toBe('current database');
  });

  it('changes nothing without a "yes"', () => {
    const archive = makeArchive('good.tgz', { 'bot.sqlite': 'restored database' });
    expect(run('restore-sqlite.sh', archive, 'ok', 'no\n').status).toBe(1);
    expectUntouched();
  });

  it('refuses a truncated archive before the prompt', () => {
    // Losing the end still leaves a readable ./bot.sqlite entry in the listing.
    const archive = makeArchive('good.tgz', { 'bot.sqlite': 'x', 'z.bin': 'y'.repeat(200_000) });
    const bytes = readFileSync(archive);
    writeFileSync(archive, bytes.subarray(0, bytes.length - 20));
    const { status, output } = run('restore-sqlite.sh', archive, 'ok', 'yes\n');
    expect(status).toBe(1);
    expect(output).toContain('Nothing was changed');
    expect(output).not.toContain('about to wipe');
    expectUntouched();
  });

  it('refuses a file that is not an archive', () => {
    const archive = join(backups, 'dt.tgz');
    writeFileSync(archive, 'not an archive');
    const { status, output } = run('restore-sqlite.sh', archive, 'ok', 'yes\n');
    expect(status).toBe(1);
    expect(output).toContain('Nothing was changed');
    expectUntouched();
  });

  it('refuses an archive with the database in data/', () => {
    const archive = makeArchive('old-recipe.tgz', { 'data/bot.sqlite': 'restored database' });
    const { status, output } = run('restore-sqlite.sh', archive, 'ok', 'yes\n');
    expect(status).toBe(1);
    expect(output).toContain('no ./bot.sqlite');
    expectUntouched();
  });

  it.each([
    { mode: 'running', message: 'a running container uses volume' },
    { mode: 'ps-fails', message: 'could not ask Docker' },
  ])('refuses when it cannot rule out a running bot: $mode', ({ mode, message }) => {
    const archive = makeArchive('good.tgz', { 'bot.sqlite': 'restored database' });
    const { status, output } = run('restore-sqlite.sh', archive, mode, 'yes\n');
    expect(status).toBe(1);
    expect(output).toContain(message);
    expectUntouched();
  });

  it('refuses a missing file', () => {
    const missing = join(backups, 'missing.tgz');
    expect(run('restore-sqlite.sh', missing, 'ok', 'yes\n').status).toBe(1);
    expect(existsSync(missing)).toBe(false);
    expectUntouched();
  });
});
