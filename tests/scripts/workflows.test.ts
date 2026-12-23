/**
 * Guards the rule that a push only deploys after CI passes. The `if:`
 * conditions are evaluated as JavaScript, which covers the operators they
 * use; how GitHub itself skips jobs is modelled, not tested.
 */
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const workflow = (name: string): string =>
  readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), 'utf8');

/** The text of one job, up to the next key at the same indentation. */
const jobText = (name: string): string => {
  const match = new RegExp(`^  ${name}:\\n((?: {4}.*\\n|\\n)+)`, 'm').exec(workflow('deploy.yml'));
  if (!match?.[1]) throw new Error(`job ${name} not found`);
  return match[1];
};

const condition = (job: string): string => {
  const match = /^ {4}if: (?:\|\n((?: {6}.*\n)+)|(.*)\n)/m.exec(jobText(job));
  const text = match?.[1] ?? match?.[2];
  if (!text) throw new Error(`job ${job} has no condition`);
  return text;
};

type JobResult = 'success' | 'failure' | 'cancelled' | 'skipped';

interface Run {
  readonly event: 'push' | 'workflow_dispatch';
  readonly check?: JobResult;
  readonly build?: JobResult;
  readonly cancelled?: boolean;
}

const evaluate = (job: string, run: Run): boolean => {
  const text = condition(job);
  const needs = {
    check: { result: run.check ?? 'skipped' },
    build: { result: run.build ?? 'skipped' },
  };
  // Without a status function GitHub adds `success() &&` to the condition.
  if (!/\b(?:always|cancelled|failure|success)\(\)/.test(text)) {
    if (run.cancelled || (job === 'build' && needs.check.result !== 'success')) return false;
  }
  return Boolean(
    runInNewContext(text, {
      github: { repository: 'Vladkarok/discord-translate', event_name: run.event },
      needs,
      always: () => true,
      cancelled: () => run.cancelled ?? false,
    }),
  );
};

/** The names declared under `key`, which is indented by `indent` spaces. */
const declaredNames = (text: string, key: string, indent: number): string[] => {
  const pad = ' '.repeat(indent);
  const block = new RegExp(`^${pad}${key}:\\n((?:${pad}  .*\\n)+)`, 'm').exec(text)?.[1] ?? '';
  return [...block.matchAll(new RegExp(`^${pad}  (\\w+):`, 'gm'))].map(([, name]) => name ?? '');
};

/** What the deploy step gets as IMAGE_TAG. GitHub turns a missing value into ''. */
const imageTag = (event: Run['event']): unknown => {
  const text = /^ {10}IMAGE_TAG: \$\{\{ (.+) \}\}$/m.exec(jobText('deploy'))?.[1];
  if (!text) throw new Error('IMAGE_TAG not found');
  const values = (names: string[], prefix: string): Record<string, string> =>
    Object.fromEntries(names.map((name) => [name, `${prefix} ${name}`]));
  const dispatched = event === 'workflow_dispatch';
  // Only declared names have a value, and a dispatch skips the build.
  const inputs = declaredNames(workflow('deploy.yml'), 'inputs', 4);
  const outputs = declaredNames(jobText('build'), 'outputs', 4);
  return (
    runInNewContext(text, {
      github: { event_name: event },
      inputs: dispatched ? values(inputs, 'input') : {},
      needs: { build: { outputs: dispatched ? {} : values(outputs, 'output') } },
    }) ?? ''
  );
};

describe('deploy workflow', () => {
  it('deploys the requested tag on a dispatch and the built one on a push', () => {
    expect(imageTag('workflow_dispatch')).toBe('input image_tag');
    expect(imageTag('push')).toBe('output image_tag');
  });

  it.each<Run & { readonly deploys: boolean }>([
    { event: 'push', check: 'success', build: 'success', deploys: true },
    { event: 'push', check: 'success', build: 'failure', deploys: false },
    { event: 'push', check: 'failure', build: 'skipped', deploys: false },
    { event: 'push', check: 'failure', build: 'success', deploys: false },
    { event: 'push', check: 'cancelled', build: 'skipped', deploys: false },
    { event: 'push', check: 'success', build: 'success', cancelled: true, deploys: false },
    { event: 'workflow_dispatch', deploys: true },
    { event: 'workflow_dispatch', cancelled: true, deploys: false },
  ])('$event, check $check, build $build, cancelled $cancelled: $deploys', (run) => {
    expect(evaluate('deploy', run)).toBe(run.deploys);
  });

  it('builds only after CI passes', () => {
    expect(jobText('check')).toContain('uses: ./.github/workflows/ci.yml');
    expect(jobText('build')).toMatch(/^ {4}needs: \[check\]$/m);
    expect(jobText('deploy')).toMatch(/^ {4}needs: \[check, build\]$/m);
    expect(evaluate('build', { event: 'push', check: 'success' })).toBe(true);
    expect(evaluate('build', { event: 'push', check: 'failure' })).toBe(false);
    expect(evaluate('build', { event: 'workflow_dispatch' })).toBe(false);
  });

  it('does not run CI a second time for the same push', () => {
    expect(workflow('ci.yml')).not.toMatch(/^ {2}push:/m);
    expect(workflow('ci.yml')).toMatch(/^ {2}pull_request:/m);
  });

  it('neither publishes nor defaults to a moving tag', () => {
    expect(workflow('deploy.yml')).not.toMatch(/(?<!ubuntu-)latest/i);
    expect(workflow('deploy.yml')).toMatch(/image_tag:\n.*\n {8}required: true\n/);
  });

  it('passes values to the shell through env, not by interpolation', () => {
    for (const [step] of workflow('deploy.yml').matchAll(/^ +run: .*\n(?: {10}.*\n)*/gm)) {
      expect(step).not.toContain('${{');
    }
  });
});
