/**
 * Resolves the compose files with the real `docker compose config` (no
 * daemon needed) in the two layouts that exist: a clone and the VPS.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const hasCompose = spawnSync('docker', ['compose', 'version']).status === 0;

interface BotService {
  readonly image: string;
  readonly init?: boolean;
  readonly build?: { readonly context: string };
}

describe.skipIf(!hasCompose)('compose layouts', { timeout: 60_000 }, () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dt-compose-'));
    writeFileSync(join(dir, '.env'), 'DISCORD_TOKEN=dummy\n');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const resolveBot = (...files: string[]): BotService => {
    for (const file of files) copyFileSync(join(repoRoot, file), join(dir, file));
    const { status, stdout, stderr } = spawnSync(
      'docker',
      ['compose', 'config', '--format', 'json'],
      { cwd: dir, encoding: 'utf8', env: { PATH: process.env['PATH'], HOME: process.env['HOME'] } },
    );
    expect(status, stderr).toBe(0);
    return (JSON.parse(stdout) as { services: { bot: BotService } }).services.bot;
  };

  it('builds from source in a clone', () => {
    const bot = resolveBot('docker-compose.yml', 'docker-compose.override.yml');
    expect(bot.build?.context).toBeDefined();
    expect(bot.image).toBe('ghcr.io/vladkarok/discord-translate:dev');
    expect(bot.init).toBe(true);
  });

  it('never builds on the VPS, which gets only the base file', () => {
    const bot = resolveBot('docker-compose.yml');
    expect(bot.build).toBeUndefined();
    expect(bot.init).toBe(true);
  });
});
