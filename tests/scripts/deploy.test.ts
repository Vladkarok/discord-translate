/**
 * Runs scripts/deploy.sh for real, with fake ssh, scp and docker commands
 * in front on PATH. The "VPS" is a temporary directory.
 */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const shims = fileURLToPath(new URL('./shims/deploy', import.meta.url));

const OLD = 'aaaaaaa';
const NEW = 'bbbbbbb';
const TOKEN = 'fake-registry-token';
const LIVE_BEFORE = `services:\n  bot:\n    image: ghcr.io/vladkarok/discord-translate:${OLD}\n`;

let sandbox: string;
let app: string;
let state: string;
let home: string;

const appFile = (name: string): string => join(app, name);
const stateFile = (name: string): string => join(state, name);
const read = (path: string): string => readFileSync(path, 'utf8');
const lines = (path: string): string[] => read(path).split('\n').filter(Boolean);

interface Result {
  readonly status: number | null;
  readonly output: string;
}

const environment = (env: Record<string, string>): Record<string, string> => ({
  PATH: `${shims}${delimiter}${process.env['PATH'] ?? ''}`,
  HOME: home,
  TMPDIR: join(sandbox, 'tmp'),
  FAKE_STATE: state,
  FAKE_HOME: home,
  REPO_OWNER: 'vladkarok',
  IMAGE_TAG: NEW,
  GHCR_TOKEN: TOKEN,
  DEPLOY_SSH_ALIAS: 'fake-host',
  DEPLOY_APP_DIR: app,
  DEPLOY_READY_TIMEOUT: '30',
  DEPLOY_SETTLE: '0',
  ...env,
});

const deploy = (env: Record<string, string> = {}, cwd = repoRoot): Result => {
  const result = spawnSync('bash', ['scripts/deploy.sh'], {
    cwd,
    encoding: 'utf8',
    timeout: 50_000,
    env: environment(env),
  });
  return { status: result.status, output: result.stdout + result.stderr };
};

const runningContainer = (tag: string, status = 'running', restarts = 0): void => {
  writeFileSync(stateFile('tag'), `${tag}\n`);
  writeFileSync(stateFile('status'), `${status}\n`);
  writeFileSync(stateFile('restarts'), `${restarts}\n`);
  writeFileSync(stateFile('exit'), '0\n');
  writeFileSync(
    stateFile('bot.log'),
    '{"msg":"bot.ready"}\n{"msg":"translate.success","userId":"FAKE-USER-ID"}\n',
  );
  writeFileSync(stateFile('images'), `${tag}\n`);
};

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'dt-deploy-'));
  app = join(sandbox, 'app');
  state = join(sandbox, 'state');
  home = join(sandbox, 'home');
  for (const dir of [app, state, home, join(sandbox, 'tmp')]) mkdirSync(dir);
  writeFileSync(stateFile('calls.log'), '');
  writeFileSync(appFile('.env'), 'DISCORD_TOKEN=dummy\n');
  writeFileSync(appFile('docker-compose.yml'), LIVE_BEFORE);
  runningContainer(OLD);
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

describe('scripts/deploy.sh', { timeout: 60_000 }, () => {
  describe('on success', () => {
    it('pins the tag in the live compose file and starts it', () => {
      const { status, output } = deploy();
      expect(output).toContain('Deploy complete');
      expect(status).toBe(0);

      const live = read(appFile('docker-compose.yml'));
      expect(live).toContain(`image: ghcr.io/vladkarok/discord-translate:${NEW}\n`);
      expect(live).not.toContain('IMAGE_TAG:-');
      expect(live).not.toMatch(/^\s*build:/m);
      expect(statSync(appFile('docker-compose.yml')).mode & 0o777).toBe(0o644);
      expect(read(stateFile('tag'))).toBe(`${NEW}\n`);
    });

    it('accepts a full SHA and deploys its published short tag', () => {
      expect(deploy({ IMAGE_TAG: NEW + '0'.repeat(33) }).status).toBe(0);
      expect(read(stateFile('tag'))).toBe(`${NEW}\n`);
      expect(lines(appFile('.deployed-tags'))).toEqual([OLD, NEW]);
    });

    it('records the previous and the new tag', () => {
      expect(deploy().status).toBe(0);
      expect(lines(appFile('.deployed-tags'))).toEqual([OLD, NEW]);
    });

    it('does not record the same tag twice in a row', () => {
      expect(deploy().status).toBe(0);
      expect(deploy().status).toBe(0);
      expect(lines(appFile('.deployed-tags'))).toEqual([OLD, NEW]);
    });

    it('does not record a tag that a rollback could not deploy, or a crashing one', () => {
      runningContainer('latest');
      expect(deploy().status).toBe(0);
      expect(lines(appFile('.deployed-tags'))).toEqual([NEW]);

      rmSync(appFile('.deployed-tags'));
      runningContainer(OLD, 'restarting', 4);
      expect(deploy().status).toBe(0);
      expect(lines(appFile('.deployed-tags'))).toEqual([NEW]);
    });

    it('works on a host with no container yet', () => {
      for (const name of ['tag', 'status', 'restarts', 'exit', 'bot.log']) rmSync(stateFile(name));
      rmSync(appFile('docker-compose.yml'));
      expect(deploy().status).toBe(0);
      expect(lines(appFile('.deployed-tags'))).toEqual([NEW]);
    });

    it('copies runnable backup and restore scripts', () => {
      expect(deploy().status).toBe(0);
      expect(readdirSync(appFile('scripts')).sort()).toEqual([
        'backup-sqlite.sh',
        'restore-sqlite.sh',
      ]);
      expect(statSync(appFile('scripts/restore-sqlite.sh')).mode & 0o111).not.toBe(0);
    });

    it('logs in with a private docker config and leaves no secrets behind', () => {
      mkdirSync(join(home, '.docker/cli-plugins'), { recursive: true });
      writeFileSync(join(home, '.docker/cli-plugins/docker-compose'), 'plugin');
      writeFileSync(join(home, '.docker/config.json'), 'host login');

      const { status, output } = deploy();
      expect(status).toBe(0);
      expect(read(stateFile('login-token'))).toBe(TOKEN);
      expect(output).not.toContain(TOKEN);
      expect(read(join(home, '.docker/config.json'))).toBe('host login');
      expect(read(join(home, '.docker/cli-plugins/docker-compose'))).toBe('plugin');
      expect(existsSync(read(stateFile('docker-config-path')).trim())).toBe(false);
      expect(read(stateFile('token-after-login'))).toBe('');
      expect(readdirSync(app).sort()).toEqual([
        '.deployed-tags',
        '.env',
        '.ops.lock',
        'deploy.log',
        'docker-compose.yml',
        'scripts',
      ]);
      // Others may open it, so it also works after root created it.
      expect(statSync(appFile('.ops.lock')).mode & 0o777).toBe(0o644);
      expect(readdirSync(join(sandbox, 'tmp'))).toEqual([]);
    });

    it('redeploys the running tag even if that container crashed once before', () => {
      runningContainer(NEW, 'running', 1);
      const { status } = deploy();
      expect(status).toBe(0);
      expect(read(stateFile('restarts'))).toBe('0\n');
    });

    it('survives docker commands that read all of their stdin', () => {
      writeFileSync(stateFile('images'), ['1111111', '2222222', '3333333', OLD].join('\n') + '\n');
      const { status, output } = deploy({ FAKE_DRAIN_STDIN: '1' });
      expect(output).toContain('Deploy complete');
      expect(status).toBe(0);
      expect(read(stateFile('tag'))).toBe(`${NEW}\n`);
      expect(lines(appFile('.deployed-tags'))).toEqual([OLD, NEW]);
      expect(lines(stateFile('images')).sort()).toEqual([OLD, NEW]);
    });

    it('finds bot.ready at the start of a long log', () => {
      expect(deploy({ FAKE_MODE: 'ready-long-log', DEPLOY_READY_TIMEOUT: '10' }).status).toBe(0);
    });
  });

  it.each(['ok', 'pull-fails', 'up-fails', 'restart'])(
    'keeps compose output, which can quote .env values, in a private file: %s',
    (mode) => {
      // Left by an earlier deploy, with a mode that must not survive.
      writeFileSync(appFile('deploy.log'), 'from the previous deploy\n', { mode: 0o644 });
      const { output } = deploy({ FAKE_MODE: mode });
      expect(output).not.toContain('FAKE-ENV-SECRET');
      const composeLog = read(appFile('deploy.log'));
      expect(composeLog).toContain('FAKE-ENV-SECRET');
      expect(composeLog).not.toContain('from the previous deploy');
      expect(statSync(appFile('deploy.log')).mode & 0o777).toBe(0o600);
      if (mode !== 'ok') expect(output).toContain('deploy.log');
    },
  );

  describe('image cleanup', () => {
    it('keeps the last three distinct healthy tags and only touches this repo', () => {
      writeFileSync(
        appFile('.deployed-tags'),
        ['1111111', '2222222', '3333333', OLD, '3333333', OLD].join('\n') + '\n',
      );
      writeFileSync(
        stateFile('images'),
        ['1111111', '2222222', '3333333', OLD, 'latest', 'ccccccc'].join('\n') + '\n',
      );
      expect(deploy().status).toBe(0);
      expect(lines(stateFile('images')).sort()).toEqual(['3333333', OLD, NEW]);
      expect(existsSync(stateFile('pruned'))).toBe(false);
    });

    it('does not fail the deploy when the cleanup fails', () => {
      const { status, output } = deploy({ FAKE_MODE: 'images-fails' });
      expect(output).toContain('Deploy complete');
      expect(status).toBe(0);
    });
  });

  describe('while another deploy runs', () => {
    const NEXT = 'ccccccc';

    /** Starts a deploy of NEW and stops it in the middle of its pull. */
    const startFirst = async (): Promise<() => Promise<unknown[]>> => {
      const gate = stateFile('gate');
      const child = spawn('bash', ['scripts/deploy.sh'], {
        cwd: repoRoot,
        stdio: 'ignore',
        env: environment({ FAKE_PULL_GATE: gate }),
      });
      const exited = once(child, 'exit');
      while (!existsSync(`${gate}.reached`)) await sleep(20);
      return () => {
        writeFileSync(gate, '');
        return exited;
      };
    };

    it('fails when that one does not end in time', async () => {
      const finishFirst = await startFirst();
      const { status, output } = deploy({ IMAGE_TAG: NEXT, DEPLOY_LOCK_TIMEOUT: '1' });
      expect(status).toBe(75);
      expect(output).toContain('Nothing was changed');
      expect(read(appFile('docker-compose.yml'))).toBe(LIVE_BEFORE);

      // The first one still has its own files and finishes.
      expect(await finishFirst()).toEqual([0, null]);
      expect(read(stateFile('tag'))).toBe(`${NEW}\n`);
      expect(read(appFile('docker-compose.yml'))).toContain(`:${NEW}\n`);
      expect(lines(appFile('.deployed-tags'))).toEqual([OLD, NEW]);
    });

    it('waits for that one and then deploys', async () => {
      const finishFirst = await startFirst();
      const second = spawn('bash', ['scripts/deploy.sh'], {
        cwd: repoRoot,
        stdio: 'ignore',
        env: environment({ IMAGE_TAG: NEXT }),
      });
      const secondExited = once(second, 'exit');
      await sleep(700);
      expect(second.exitCode).toBeNull();
      expect(read(stateFile('calls.log')).match(/^docker login/gm)).toHaveLength(1);

      expect(await finishFirst()).toEqual([0, null]);
      expect(await secondExited).toEqual([0, null]);
      expect(read(stateFile('tag'))).toBe(`${NEXT}\n`);
      expect(lines(appFile('.deployed-tags'))).toEqual([OLD, NEW, NEXT]);
    });
  });

  it('works with a lock file that belongs to another user', () => {
    writeFileSync(appFile('.ops.lock'), '', { mode: 0o444 });
    expect(deploy().status).toBe(0);
  });

  it('copies to an application directory with a space in its name', () => {
    const spaced = join(sandbox, 'my app');
    renameSync(app, spaced);
    app = spaced;
    expect(deploy().status).toBe(0);
    expect(read(appFile('docker-compose.yml'))).toContain(`:${NEW}\n`);
  });

  describe('on failure', () => {
    it('refuses while the container of an interrupted restore runs', () => {
      const { status, output } = deploy({ FAKE_MODE: 'restore-runs' });
      expect(status).toBe(75);
      expect(output).toContain('interrupted restore');
      expect(read(appFile('docker-compose.yml'))).toBe(LIVE_BEFORE);
      expect(read(stateFile('tag'))).toBe(`${OLD}\n`);
    });

    it('leaves the live file and container alone when the pull fails', () => {
      const { status, output } = deploy({ FAKE_MODE: 'pull-fails' });
      expect(status).not.toBe(0);
      expect(output).toContain('was not touched');
      expect(read(appFile('docker-compose.yml'))).toBe(LIVE_BEFORE);
      expect(read(stateFile('tag'))).toBe(`${OLD}\n`);
      expect(read(stateFile('calls.log'))).not.toContain('compose up');
      expect(readdirSync(app).sort()).toEqual([
        '.env',
        '.ops.lock',
        'deploy.log',
        'docker-compose.yml',
        'scripts',
      ]);
    });

    it.each([
      { mode: 'scp-cut-off', reason: '' },
      { mode: 'scp-damages', reason: 'restore-sqlite.sh did not arrive intact' },
      { mode: 'ssh-fails', reason: '' },
    ])('leaves the live files alone and cleans up: $mode', ({ mode, reason }) => {
      mkdirSync(appFile('scripts'));
      for (const name of ['backup-sqlite.sh', 'restore-sqlite.sh']) {
        writeFileSync(appFile(`scripts/${name}`), `echo old ${name}\n`);
      }
      const { status, output } = deploy({ FAKE_MODE: mode });
      expect(status).not.toBe(0);
      expect(output).toContain(reason);
      expect(readdirSync(app).sort()).toEqual(['.env', 'docker-compose.yml', 'scripts']);
      expect(read(appFile('docker-compose.yml'))).toBe(LIVE_BEFORE);
      expect(readdirSync(appFile('scripts'))).toHaveLength(2);
      expect(read(appFile('scripts/backup-sqlite.sh'))).toBe('echo old backup-sqlite.sh\n');
      expect(read(appFile('scripts/restore-sqlite.sh'))).toBe('echo old restore-sqlite.sh\n');
      expect(read(stateFile('calls.log'))).not.toMatch(/^docker /m);
    });

    it('does not record a tag when the container runs another image', () => {
      const { status, output } = deploy({ FAKE_MODE: 'wrong-image' });
      expect(status).toBe(1);
      expect(output).toContain('does not run the image');
      expect(output).not.toContain('Deploy complete');
      expect(lines(appFile('.deployed-tags'))).toEqual([OLD]);
    });

    it.each([
      { mode: 'restart', reason: 'not healthy', restarts: 1 },
      { mode: 'crash-after-ready', reason: 'not healthy', restarts: 1 },
      { mode: 'never-ready', reason: 'no bot.ready within 1s', restarts: 0 },
    ])('fails without printing bot logs: $mode', ({ mode, reason, restarts }) => {
      const { status, output } = deploy({
        FAKE_MODE: mode,
        DEPLOY_READY_TIMEOUT: mode === 'never-ready' ? '1' : '30',
      });
      expect(status).toBe(1);
      expect(output).toContain(reason);
      expect(output).toContain(`restarts=${restarts}`);
      expect(output).toContain(`Healthy tags, oldest first: ${OLD}\n`);
      expect(output).toContain('docker compose logs');
      expect(output).not.toContain('FAKE-USER-ID');
      expect(output).not.toContain('Deploy complete');
      // The failed tag stays in place, but is not offered for a rollback.
      expect(read(appFile('docker-compose.yml'))).toContain(`:${NEW}\n`);
      expect(lines(appFile('.deployed-tags'))).toEqual([OLD]);
    });

    it('reports a failed `docker compose up`', () => {
      const { status, output } = deploy({ FAKE_MODE: 'up-fails' });
      expect(status).toBe(1);
      expect(output).toContain('docker compose up failed');
      expect(output).not.toContain('FAKE-USER-ID');
    });

    it.each(['latest', 'dev', 'abc12', 'ABCDEF1', 'aaaaaaa;id', 'aaaaaaa\nbbbbbbb'])(
      'refuses the tag %j before contacting the host',
      (tag) => {
        const { status, output } = deploy({ IMAGE_TAG: tag });
        expect(status).toBe(2);
        expect(output).toContain('must be a commit SHA');
        expect(read(stateFile('calls.log'))).toBe('');
      },
    );

    it('stops before contacting the host when the tag cannot be pinned', () => {
      const clone = join(sandbox, 'clone');
      mkdirSync(join(clone, 'scripts'), { recursive: true });
      const compose = read(join(repoRoot, 'docker-compose.yml')).replace('IMAGE_TAG:-dev', 'TAG');
      writeFileSync(join(clone, 'docker-compose.yml'), compose);
      copyFileSync(join(repoRoot, 'scripts/deploy.sh'), join(clone, 'scripts/deploy.sh'));
      const { status, output } = deploy({}, clone);
      expect(status).toBe(1);
      expect(output).toContain('could not pin');
      expect(read(stateFile('calls.log'))).toBe('');
    });
  });
});
