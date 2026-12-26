'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const yaml = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'ci-doctor.yml'), 'utf8');
const source = yaml.split('          script: |\n')[1].split('\n').map((line) => line.slice(12)).join('\n');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const diagnose = new AsyncFunction('github', 'context', 'core', 'process', 'fetch', source);

const runner = 'The job was not acquired by Runner of type hosted even after multiple attempts';
const budget = 'The job was not started because an Actions budget is preventing further use.';
const failed = { name: 'poll', conclusion: 'failure', steps: [], runner_id: 0, runner_name: '',
  check_run_url: 'https://api.github.com/repos/example/test/check-runs/42' };
const cancelled = { ...failed, conclusion: 'cancelled' };
const application = { ...failed, runner_id: 1, steps: [{ name: 'Test', conclusion: 'failure' }] };

async function runDoctor({ runs = [[failed]], messages = [budget], existing = false, outage = false }) {
  const writes = [];
  const run = { name: 'Poll', head_sha: '1234567', conclusion: 'failure', html_url: 'example' };
  const track = (name) => async () => { writes.push(name); return { data: { number: 1 } }; };
  const github = {
    rest: {
      repos: { get: async () => ({ data: { default_branch: 'main' } }) },
      actions: {
        listWorkflowRunsForRepo: () => runs.map((_, id) => ({ ...run, id })),
        listJobsForWorkflowRun: ({ run_id }) => runs[run_id],
      },
      issues: {
        listForRepo: () => existing ? [{ number: 1, title: '[ci-doctor] Poll @ 1234567' }] : [],
        listComments: () => [],
        createLabel: async () => {},
        create: track('create'),
        createComment: track('nudge'),
        removeLabel: track('remove'),
        addLabels: track('add'),
      },
    },
    paginate: (fn, args) => fn(args),
    request: async () => ({ data: 'job log' }),
  };
  const fetched = [];
  await diagnose(github, { repo: { owner: 'example', repo: 'test' } },
    { info() {}, warning() {} }, { env: { GH_READONLY_TOKEN: 'test-token' } },
    async (url, opts) => {
      fetched.push([url, opts.headers.Authorization]);
      return {
        ok: !outage, status: outage ? 403 : 200,
        headers: { get: () => null },
        json: async () => messages.map((message) => ({ path: '.github', annotation_level: 'failure', message })),
      };
    });
  return { writes, fetched };
}

test('CI Doctor does not open or nudge on confirmed pre-start runner and budget failures', async () => {
  for (const [job, message] of [[failed, budget], [cancelled, runner]]) {
    for (const existing of [false, true]) {
      const { writes, fetched } = await runDoctor({ runs: [[job]], messages: [message], existing });
      assert.deepEqual(writes, []);
      assert.deepEqual(fetched, [[
        'https://api.github.com/repos/example/test/check-runs/42/annotations?per_page=100',
        'Bearer test-token',
      ]]);
    }
  }
});

test('CI Doctor preserves product failures and unknowns, including earlier failures at the same SHA', async () => {
  for (const options of [
    { runs: [[application]] },
    { runs: [[failed, application]] },
    { runs: [[failed], [application]] },
    { messages: [budget, 'Invalid workflow file'] },
    { messages: ['Invalid workflow file'] },
    { messages: [] },
    { outage: true },
    { runs: [[]] },
  ]) {
    assert.deepEqual((await runDoctor(options)).writes, ['create']);
    assert.deepEqual((await runDoctor({ ...options, existing: true })).writes, ['nudge', 'remove', 'add']);
  }
});
