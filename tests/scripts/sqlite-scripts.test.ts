/**
 * Runs scripts/backup-sqlite.sh and scripts/restore-sqlite.sh for real, with
 * a fake docker in front on PATH. The "volume" is a temporary directory with
 * a real database, and the helper containers run on this machine.
 */
import Database from 'better-sqlite3';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/db/migrate.js';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const shims = fileURLToPath(new URL('./shims/sqlite', import.meta.url));

let sandbox: string;
let app: string;
let volume: string;
let backups: string;

const read = (path: string): string => readFileSync(path, 'utf8');
const calls = (): string => read(join(sandbox, 'calls.log'));
const live = (): string => join(volume, 'bot.sqlite');

interface Result {
  readonly status: number | null;
  readonly output: string;
}

interface Options {
  readonly mode?: string;
  readonly input?: string;
  readonly env?: Record<string, string>;
}

const environment = ({ mode = 'ok', env = {} }: Options): Record<string, string> => ({
  PATH: `${shims}${delimiter}${process.env['PATH'] ?? ''}`,
  TMPDIR: join(sandbox, 'tmp'),
  FAKE_STATE: sandbox,
  FAKE_VOLUME: volume,
  FAKE_MODE: mode,
  DT_VOLUME_NAME: 'test-volume',
  ...env,
});

const run = (script: string, archive: string, options: Options = {}): Result => {
  const result = spawnSync('bash', [join(app, 'scripts', script), archive], {
    cwd: sandbox,
    encoding: 'utf8',
    timeout: 50_000,
    input: options.input ?? '',
    env: environment(options),
  });
  return { status: result.status, output: result.stdout + result.stderr };
};

const backup = (archive: string, options: Options = {}): Result =>
  run('backup-sqlite.sh', archive, options);
const restore = (archive: string, options: Options = {}): Result =>
  run('restore-sqlite.sh', archive, { input: 'yes\n', ...options });

const addUser = (db: Database.Database, id: string): void => {
  db.prepare(
    `INSERT INTO users (discord_user_id, role, created_at, updated_at) VALUES (?, 'friend', '', '')`,
  ).run(id);
};

/** A WAL database with the user `id` in the main file. The caller closes it. */
const openBotDatabase = (file: string, id: string): Database.Database => {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('wal_autocheckpoint = 0');
  runMigrations(db);
  addUser(db, id);
  const put = db.prepare(
    `INSERT INTO translation_cache VALUES (?, 'p', NULL, 'en', 'h', NULL, ?, '')`,
  );
  for (let i = 0; i < 50; i++) put.run(`key-${i}`, `translation ${i} `.repeat(50));
  db.pragma('wal_checkpoint(TRUNCATE)');
  return db;
};

/**
 * The files of a bot that was killed: the user `id` is in the main file, and
 * `id`-wal was committed but is only in the WAL.
 */
const makeDatabaseFiles = (directory: string, id: string): void => {
  const source = mkdtempSync(join(sandbox, 'source-'));
  const db = openBotDatabase(join(source, 'bot.sqlite'), id);
  addUser(db, `${id}-wal`);
  cpSync(source, directory, { recursive: true });
  db.close();
};

const readUsers = (directory: string): string[] => {
  // From a copy, because opening a WAL database changes the files around it.
  const copy = mkdtempSync(join(sandbox, 'read-'));
  cpSync(directory, copy, { recursive: true });
  const db = new Database(join(copy, 'bot.sqlite'), { fileMustExist: true });
  try {
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    const rows = db.prepare<[], { id: string }>('SELECT discord_user_id AS id FROM users').all();
    return rows.map(({ id }) => id).sort();
  } finally {
    db.close();
  }
};

const members = (archive: string): string[] =>
  execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).split('\n').filter(Boolean);

const unpack = (archive: string): string => {
  const directory = mkdtempSync(join(sandbox, 'unpacked-'));
  execFileSync('tar', ['-xzf', archive, '-C', directory]);
  return directory;
};

/** Packed like the archives from before the online backup: `tar . `. */
const pack = (name: string, directory: string): string => {
  const archive = join(backups, name);
  execFileSync('tar', ['-czf', archive, '-C', directory, '.']);
  return archive;
};

const goodSource = (id = 'archived'): string => {
  const directory = mkdtempSync(join(sandbox, 'archive-'));
  openBotDatabase(join(directory, 'bot.sqlite'), id).close();
  return directory;
};

const damage = (file: string): void => {
  const bytes = readFileSync(file);
  bytes.fill(0xff, 4096, bytes.length - 4096);
  writeFileSync(file, bytes);
};

const snapshot = (directory: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(directory).map((name) => [
      name,
      createHash('sha256')
        .update(readFileSync(join(directory, name)))
        .digest('hex'),
    ]),
  );

const safetyArchives = (): string[] =>
  readdirSync(backups)
    .filter((name) => name.startsWith('before-restore-'))
    .map((name) => join(backups, name));

/** Holds the lock like another script would, until the result is called. */
const holdLock = async (kind: '--exclusive' | '--shared'): Promise<() => Promise<void>> => {
  const holder = spawn(
    'bash',
    [
      '-c',
      `exec 9>>"$1"; flock ${kind} 9; echo held; read -r _ || true`,
      'bash',
      join(app, '.ops.lock'),
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  await once(holder.stdout, 'data');
  return async () => {
    const exited = once(holder, 'exit');
    holder.stdin.end();
    await exited;
  };
};

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'dt-sqlite-'));
  app = join(sandbox, 'apps/discord-translate');
  volume = join(sandbox, 'volume');
  backups = join(app, 'backups');
  for (const dir of [join(app, 'scripts'), volume, backups, join(sandbox, 'tmp')]) {
    mkdirSync(dir, { recursive: true });
  }
  for (const script of ['backup-sqlite.sh', 'restore-sqlite.sh']) {
    copyFileSync(join(repoRoot, 'scripts', script), join(app, 'scripts', script));
  }
  writeFileSync(join(sandbox, 'calls.log'), '');
  makeDatabaseFiles(volume, 'current');
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

describe('scripts/backup-sqlite.sh', { timeout: 60_000 }, () => {
  it('puts rows that are only in the WAL of a running bot into one file', () => {
    rmSync(volume, { recursive: true });
    mkdirSync(volume);
    const writer = openBotDatabase(live(), 'current');
    addUser(writer, 'wal-only');

    const out = join(sandbox, 'new-dir', 'dt.tgz');
    const { status, output } = backup(out);
    writer.close();

    expect(output).toContain('ok: backed up');
    expect(status).toBe(0);
    expect(members(out)).toEqual(['./bot.sqlite']);
    expect(readUsers(unpack(out))).toEqual(['current', 'wal-only']);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(sandbox, 'new-dir'))).toEqual(['dt.tgz']);
  });

  it('reads the WAL that a killed bot left without its -shm file', () => {
    rmSync(join(volume, 'bot.sqlite-shm'));
    const out = join(backups, 'dt.tgz');
    expect(backup(out).status).toBe(0);
    expect(readUsers(unpack(out))).toEqual(['current', 'current-wal']);
  });

  it('updates the target of a symlink', () => {
    const target = join(sandbox, 'elsewhere.tgz');
    const link = join(backups, 'latest.tgz');
    writeFileSync(target, 'good old backup');
    symlinkSync(target, link);
    expect(backup(link).status).toBe(0);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(members(target)).toEqual(['./bot.sqlite']);
  });

  it.each<{ readonly problem: string; readonly mode?: string; readonly prepare?: () => void }>([
    { problem: 'the container fails', mode: 'run-fails' },
    { problem: 'the output is cut off', mode: 'run-truncates' },
    { problem: 'no database', prepare: () => rmSync(live()) },
    {
      problem: 'an empty database',
      prepare: () => {
        rmSync(join(volume, 'bot.sqlite-wal'));
        truncateSync(live());
      },
    },
    { problem: 'a damaged database', prepare: () => damage(live()) },
    {
      problem: 'a missing table',
      prepare: () => {
        const db = new Database(live());
        db.exec('DROP TABLE owner_prefs');
        db.close();
      },
    },
  ])('keeps the existing archive when there is $problem', ({ mode = 'ok', prepare }) => {
    prepare?.();
    const out = join(backups, 'dt.tgz');
    writeFileSync(out, 'good old backup');
    const { status, output } = backup(out, { mode });
    expect(status).not.toBe(0);
    expect(output).toContain('was not written');
    expect(output).not.toContain('ok:');
    expect(read(out)).toBe('good old backup');
    expect(readdirSync(backups)).toEqual(['dt.tgz']);
  });

  it('runs from the documented cron line', () => {
    const doc = read(join(repoRoot, 'docs/deploy/vps.md'));
    const line =
      /^0 4 \* \* \* (cd \$HOME\/apps\/discord-translate && .*backup-sqlite\.sh.*)$/m.exec(doc);
    const command = (line?.[1] ?? '').replaceAll('\\%', '%');
    const { status } = spawnSync('/bin/sh', ['-c', command], {
      cwd: '/',
      input: '',
      env: { ...environment({}), HOME: sandbox },
    });
    expect(status).toBe(0);
    expect(statSync(join(app, '.ops.lock')).mode & 0o777).toBe(0o644);
    expect(read(join(backups, 'cron.log'))).toMatch(/^ok: .*\n$/);
    const [day] = readdirSync(backups).filter((name) => name !== 'cron.log');
    expect(day).toMatch(/^dt-day-\d\d\.tgz$/);
    expect(readUsers(unpack(join(backups, day ?? '')))).toEqual(['current', 'current-wal']);
  });

  it('waits until a restore or a deploy has ended', async () => {
    const release = await holdLock('--exclusive');
    const out = join(backups, 'dt.tgz');
    const child = spawn('bash', [join(app, 'scripts/backup-sqlite.sh'), out], {
      cwd: sandbox,
      stdio: 'ignore',
      env: environment({}),
    });
    const exited = once(child, 'exit');
    await sleep(700);
    expect(child.exitCode).toBeNull();
    expect(calls()).toBe('');
    await release();
    expect(await exited).toEqual([0, null]);
    expect(existsSync(out)).toBe(true);
  });

  describe('image', () => {
    const compose = 'ghcr.io/vladkarok/discord-translate:abc1234';

    it.each<{
      readonly from: string;
      readonly image: string;
      readonly env: Record<string, string>;
    }>([
      { from: 'the bot container', image: 'sha256:bot', env: { FAKE_CONTAINER: '1' } },
      { from: 'docker-compose.yml', image: compose, env: {} },
      { from: 'DT_IMAGE', image: 'mine:1', env: { FAKE_CONTAINER: '1', DT_IMAGE: 'mine:1' } },
    ])('comes from $from', ({ image, env }) => {
      expect(backup(join(backups, 'dt.tgz'), { env: { ...env, FAKE_PULLED: image } }).status).toBe(
        0,
      );
      expect(calls()).toMatch(/^docker run .*--pull=never /m);
      if (image === compose) expect(calls()).toContain(`compose in ${app}\n`);
    });

    it('is never pulled', () => {
      const { status, output } = backup(join(backups, 'dt.tgz'), { env: { FAKE_PULLED: 'other' } });
      expect(status).toBe(1);
      expect(output).toContain(`image '${compose}' is not on this host`);
      expect(calls()).not.toMatch(/docker (run|pull|compose pull)/);
    });
  });
});

describe('scripts/restore-sqlite.sh', { timeout: 60_000 }, () => {
  let before: Record<string, string>;

  beforeEach(() => {
    before = snapshot(volume);
  });

  /** Nothing in the volume changed, and it still holds every row. */
  const expectUntouched = (): void => {
    expect(snapshot(volume)).toEqual(before);
    expect(readUsers(volume)).toEqual(['current', 'current-wal']);
  };

  const expectRefusedEarly = ({ status, output }: Result): void => {
    expect(status).toBe(1);
    expect(output).not.toContain('about to replace');
    expect(calls()).not.toContain('test-volume:/data');
    expect(safetyArchives()).toEqual([]);
    expectUntouched();
  };

  it('replaces the database and saves the current one', () => {
    writeFileSync(join(volume, '.bot.sqlite.restore'), 'left by an interrupted run');
    const { status, output } = restore(pack('good.tgz', goodSource()));
    expect(output).toContain('ok: restored');
    expect(status).toBe(0);
    expect(readdirSync(volume)).toEqual(['bot.sqlite']);
    expect(readUsers(volume)).toEqual(['archived']);
    expect(calls()).toMatch(/^chown 1000:1000 .*\/\.bot\.sqlite\.restore$/m);

    const [saved = ''] = safetyArchives();
    expect(output).toContain(`restore ${saved}`);
    expect(basename(saved)).toMatch(/^before-restore-\d{8}T\d{6}Z\.tgz$/);
    expect(statSync(saved).mode & 0o777).toBe(0o600);
    expect(readUsers(unpack(saved))).toEqual(['current', 'current-wal']);
    // The staging directory held readable translations.
    expect(readdirSync(join(sandbox, 'tmp')).filter((name) => name.startsWith('tmp.'))).toEqual([]);
  });

  it('is undone by restoring the saved archive', () => {
    expect(restore(pack('good.tgz', goodSource())).status).toBe(0);
    const [saved = ''] = safetyArchives();
    const copy = join(sandbox, 'saved.tgz');
    copyFileSync(saved, copy);
    rmSync(saved); // both runs may fall into the same second
    expect(restore(copy).status).toBe(0);
    expect(readUsers(volume)).toEqual(['current', 'current-wal']);
  });

  it('never overwrites a saved archive', () => {
    const taken = Array.from({ length: 20 }, (_, seconds) => {
      const time = new Date(Date.now() + seconds * 1000).toISOString();
      const name = `before-restore-${time.slice(0, 19).replaceAll(/[-:]/g, '')}Z.tgz`;
      writeFileSync(join(backups, name), 'saved earlier');
      return join(backups, name);
    });
    const { status, output } = restore(pack('good.tgz', goodSource()));
    expect(status).toBe(1);
    expect(output).toContain('could not save the current database');
    expect(taken.map(read)).toEqual(taken.map(() => 'saved earlier'));
    expectUntouched();
  });

  it('restores rows that are only in the WAL of an older archive', () => {
    const legacy = mkdtempSync(join(sandbox, 'legacy-'));
    makeDatabaseFiles(legacy, 'legacy');
    writeFileSync(join(legacy, 'bot.sqlite-shm'), Buffer.alloc(32_768, 7));
    const archive = pack('legacy.tgz', legacy);
    expect(members(archive).sort()).toEqual([
      './',
      './bot.sqlite',
      './bot.sqlite-shm',
      './bot.sqlite-wal',
    ]);
    expect(restore(archive).status).toBe(0);
    expect(readdirSync(volume)).toEqual(['bot.sqlite']);
    expect(readUsers(volume)).toEqual(['legacy', 'legacy-wal']);
  });

  it('works on a fresh host with no volume', () => {
    rmSync(volume, { recursive: true });
    const { status, output } = restore(pack('good.tgz', goodSource()));
    expect(output).toContain('nothing to save');
    expect(status).toBe(0);
    expect(readUsers(volume)).toEqual(['archived']);
    expect(readdirSync(backups)).toEqual(['good.tgz']);
  });

  it('replaces a damaged database and saves its files as they are', () => {
    damage(live());
    const bytes = readFileSync(live());
    expect(restore(pack('good.tgz', goodSource())).status).toBe(0);
    expect(readUsers(volume)).toEqual(['archived']);
    const [saved = ''] = safetyArchives();
    expect(readFileSync(join(unpack(saved), 'bot.sqlite')).equals(bytes)).toBe(true);
  });

  it('handles a bare file name with a colon, in both directions', () => {
    expect(backup('dt-10:00.tgz').status).toBe(0);
    expect(existsSync(join(sandbox, 'dt-10:00.tgz'))).toBe(true);
    damage(live());
    expect(restore('dt-10:00.tgz').status).toBe(0);
    expect(readUsers(volume)).toEqual(['current', 'current-wal']);
  });

  it('changes nothing without a "yes"', () => {
    expect(restore(pack('good.tgz', goodSource()), { input: 'no\n' }).status).toBe(1);
    expect(calls()).not.toContain('test-volume:/data');
    expectUntouched();
  });

  it.each<{ readonly problem: string; readonly message: string; readonly make: () => string }>([
    {
      problem: 'an empty database',
      message: 'no usable bot database',
      make: () => {
        const source = goodSource();
        truncateSync(join(source, 'bot.sqlite'));
        return pack('bad.tgz', source);
      },
    },
    {
      problem: 'a missing table',
      message: 'no usable bot database',
      make: () => {
        const source = goodSource();
        const db = new Database(join(source, 'bot.sqlite'));
        db.exec('DROP TABLE users');
        db.close();
        return pack('bad.tgz', source);
      },
    },
    {
      problem: 'a damaged database',
      message: 'no usable bot database',
      make: () => {
        const source = goodSource();
        damage(join(source, 'bot.sqlite'));
        return pack('bad.tgz', source);
      },
    },
    {
      problem: 'a symlink',
      message: 'is damaged, has no',
      make: () => {
        const source = goodSource();
        symlinkSync('/etc/passwd', join(source, 'bot.sqlite-wal'));
        return pack('bad.tgz', source);
      },
    },
    {
      problem: 'a hard link',
      message: 'is damaged, has no',
      make: () => {
        const source = goodSource();
        linkSync(join(source, 'bot.sqlite'), join(source, 'bot.sqlite-wal'));
        return pack('bad.tgz', source);
      },
    },
    {
      problem: 'another file',
      message: 'is damaged, has no',
      make: () => {
        const source = goodSource();
        writeFileSync(join(source, 'notes.txt'), 'x');
        return pack('bad.tgz', source);
      },
    },
    {
      problem: 'the database twice',
      message: 'is damaged, has no',
      make: () => {
        const archive = join(backups, 'bad.tgz');
        const [first, second] = [goodSource('first'), goodSource('second')];
        const args = ['-czf', archive, '-C', first, './bot.sqlite', '-C', second, './bot.sqlite'];
        execFileSync('tar', args);
        expect(members(archive)).toEqual(['./bot.sqlite', './bot.sqlite']);
        return archive;
      },
    },
    {
      problem: 'the database in data/',
      message: 'is damaged, has no',
      make: () => {
        const source = goodSource();
        const parent = mkdtempSync(join(sandbox, 'parent-'));
        cpSync(source, join(parent, 'data'), { recursive: true });
        return pack('bad.tgz', parent);
      },
    },
    {
      problem: 'its end cut off',
      message: 'is damaged, has no',
      make: () => {
        // The listing of this archive still shows a complete ./bot.sqlite.
        const archive = pack('bad.tgz', goodSource());
        truncateSync(archive, statSync(archive).size - 8);
        return archive;
      },
    },
    {
      problem: 'no archive format',
      message: 'is damaged, has no',
      make: () => {
        writeFileSync(join(backups, 'bad.tgz'), 'not an archive');
        return join(backups, 'bad.tgz');
      },
    },
  ])('refuses an archive with $problem', ({ message, make }) => {
    const result = restore(make());
    expect(result.output).toContain(message);
    expectRefusedEarly(result);
  });

  it.each([
    { mode: 'install-fails', saved: 1 },
    { mode: 'install-cut-off', saved: 1 },
    { mode: 'save-fails', saved: 0 },
  ])('leaves the current database usable: $mode', ({ mode, saved }) => {
    const { status, output } = restore(pack('good.tgz', goodSource()), { mode });
    expect(status).toBe(1);
    expect(output).not.toContain('ok:');
    expectUntouched();
    expect(safetyArchives()).toHaveLength(saved);
    expect(readdirSync(backups)).toHaveLength(1 + saved);
    if (saved) expect(output).toContain(`is saved in ${safetyArchives()[0]}`);
  });

  it('keeps the rows of the old WAL when the last step fails', () => {
    const { status, output } = restore(pack('good.tgz', goodSource()), { mode: 'swap-fails' });
    expect(status).toBe(1);
    expect(output).toContain(`is saved in ${safetyArchives()[0]}`);
    expect(readdirSync(volume)).toEqual(['bot.sqlite']);
    expect(readUsers(volume)).toEqual(['current', 'current-wal']);
  });

  it('does not delete a WAL that has lost its database', () => {
    rmSync(live());
    before = snapshot(volume);
    const { status, output } = restore(pack('good.tgz', goodSource()));
    expect(status).toBe(1);
    expect(output).toContain('It may hold data');
    expect(snapshot(volume)).toEqual(before);
    expect(readdirSync(backups)).toEqual(['good.tgz']);
  });

  it('notices a bot that was started while the current database was saved', () => {
    const archive = pack('good.tgz', goodSource());
    const { status, output } = restore(archive, { mode: 'started-last' });
    expect(status).toBe(1);
    expect(output).toContain('saved the current database');
    expect(output).toContain('a running container uses volume');
    expectUntouched();
  });

  it('marks the container that replaces the database, for deploy.sh', () => {
    expect(restore(pack('good.tgz', goodSource())).status).toBe(0);
    const marked = calls()
      .split('\n')
      .filter((call) => call.includes('--label=dt.restore=1'));
    expect(marked).toHaveLength(1);
    expect(marked[0]).toContain('test-volume:/data');
  });

  it.each([
    { mode: 'running', message: 'a running container uses volume' },
    { mode: 'ps-fails', message: 'could not ask Docker' },
  ])('refuses when it cannot rule out a running bot: $mode', ({ mode, message }) => {
    const result = restore(pack('good.tgz', goodSource()), { mode });
    expect(result.output).toContain(message);
    expectRefusedEarly(result);
  });

  it('notices a bot that was started during the prompt', () => {
    const { status, output } = restore(pack('good.tgz', goodSource()), { mode: 'started-later' });
    expect(status).toBe(1);
    expect(output).toContain('about to replace');
    expect(output).toContain('a running container uses volume');
    expect(calls()).not.toContain('test-volume:/data');
    expectUntouched();
  });

  it('refuses at once while a deploy or a backup runs', async () => {
    const release = await holdLock('--shared');
    const started = Date.now();
    const result = restore(pack('good.tgz', goodSource()));
    expect(Date.now() - started).toBeLessThan(5_000);
    await release();
    expect(result.output).toContain('is running (lock:');
    expectRefusedEarly(result);
  });

  it('says how to get the image when it is missing', () => {
    const archive = pack('good.tgz', goodSource());
    const result = restore(archive, { env: { FAKE_PULLED: 'other' } });
    expect(result.output).toContain('docker compose pull bot');
    expectRefusedEarly(result);
  });

  it('refuses a missing file', () => {
    expectRefusedEarly(restore(join(dirname(backups), 'missing.tgz')));
  });
});
