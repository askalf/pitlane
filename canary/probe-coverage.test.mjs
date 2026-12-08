// node --test canary/probe-coverage.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coverage } from './probe-coverage.mjs';
import { askBody, probeRun, probeTitle, redlineProbe } from './redline-probe.mjs';

const job = (o = {}) => ({ name: 'probe (a)', status: 'completed', conclusion: 'success', runner_name: 'pool-e3', ...o });
const plant = { name: 'plant', status: 'completed', conclusion: 'success', runner_name: 'pool-e7', started_at: '2026-12-08T07:41:10Z' };

test('a passing probe on a pool row covers the pool', () => {
  const r = coverage([plant, job(), job({ name: 'probe (b)', runner_name: 'pitlane-exec-e1' })]);
  assert.equal(r.pool, true);
  assert.equal(r.settled, true);
  assert.deepEqual(r.probes, [
    { name: 'probe (a)', runner: 'pool-e3', conclusion: 'success' },
    { name: 'probe (b)', runner: 'pitlane-exec-e1', conclusion: 'success' },
  ]);
});

test('the plant on a pool row is not a probe from one', () => {
  assert.equal(coverage([plant, job({ runner_name: 'pitlane-exec-e1' })]).pool, false);
});

test('a failed or unfinished probe on a pool row does not count', () => {
  assert.equal(coverage([job({ conclusion: 'failure' })]).pool, false);
  const open = coverage([job({ status: 'in_progress', conclusion: null })]);
  assert.equal(open.pool, false);
  assert.equal(open.settled, false);
});

test('only pool-e<n> is a pool row; a row whose name merely holds "pool" is not', () => {
  assert.equal(coverage([job({ runner_name: 'pool-e12' })]).pool, true);
  for (const runner_name of ['pool-ex', 'my-pool-e1', 'pool-e1-old', null]) assert.equal(coverage([job({ runner_name })]).pool, false, String(runner_name));
});

test('a single probe job (no matrix) is still a probe; no probes is unsettled', () => {
  assert.equal(coverage([job({ name: 'probe' })]).pool, true);
  assert.deepEqual(coverage(undefined), { probes: [], pool: false, settled: false, plantStarted: null });
  assert.equal(coverage([{ name: 'probe-coverage', status: 'completed', conclusion: 'success', runner_name: 'pool-e1' }]).pool, false);
});

test('a job of another name is not one of this run\'s probes', () => {
  assert.deepEqual(coverage([job({ name: 'probe-redline', runner_name: 'pool-e2' })]).probes, []);
});

test('coverage gives the plant job\'s start, which dates the Redline probe\'s run', () => {
  assert.equal(coverage([plant, job()]).plantStarted, '2026-12-08T07:41:10Z');
  assert.equal(coverage([job()]).plantStarted, null);
});

test('the ask dispatches redline.yml on the given branch with the canary run and its mode', () => {
  assert.deepEqual(askBody('main', 4242, 'report'), { ref: 'main', inputs: { probe: '4242', mode: 'report' } });
  assert.deepEqual(askBody('main', '4242', 'enforce'), { ref: 'main', inputs: { probe: '4242', mode: 'enforce' } });
  assert.equal(askBody('main', '4242', 'anything else').inputs.mode, 'enforce');
});

test('the probe run is the newest dispatch titled for this canary run and mode since its plant started', () => {
  const run = (o = {}) => ({ id: 1, event: 'workflow_dispatch', display_title: probeTitle(4242, 'enforce'), created_at: '2026-12-08T07:41:15Z', status: 'completed', ...o });
  const since = '2026-12-08T07:41:10Z';
  assert.equal(probeTitle(4242, 'enforce'), 'Redline probe for canary run 4242 (enforce)', 'the title redline.yml\'s run-name writes');
  assert.equal(probeRun([run()], 4242, 'enforce', since).id, 1);
  assert.equal(probeRun([run({ id: 2, created_at: '2026-12-08T07:41:12Z' }), run({ id: 3, created_at: '2026-12-08T07:41:20Z' })], 4242, 'enforce', since).id, 3, 'the newest');
  assert.equal(probeRun([run({ created_at: '2026-12-08T07:30:00Z' })], 4242, 'enforce', since), null, 'an earlier attempt\'s probe is not this plant\'s');
  assert.equal(probeRun([run({ display_title: probeTitle(4243, 'enforce') })], 4242, 'enforce', since), null, 'another canary run\'s');
  assert.equal(probeRun([run({ id: 9, display_title: probeTitle(4242, 'report'), created_at: '2026-12-08T07:41:30Z' }), run()], 4242, 'enforce', since).id, 1, 'a newer report probe is not an enforce run\'s');
  assert.equal(probeRun([run({ display_title: probeTitle(4242, 'report') })], 4242, 'report', since).id, 1);
  assert.equal(probeRun([run({ display_title: 'Redline review askalf/app#7 @ 0123' })], 4242, 'enforce', since), null, 'a review');
  assert.equal(probeRun([run({ event: 'pull_request' })], 4242, 'enforce', since), null, 'a pull request titled like one');
  assert.equal(probeRun([run()], 4242, 'enforce', null), null, 'no plant start, so no run can be dated');
  assert.equal(probeRun(undefined, 4242, 'enforce', since), null);
});

test('the Redline probe covers the Redline rows only when its probe job passed on one', () => {
  const red = (o = {}) => ({ name: 'probe', status: 'completed', conclusion: 'success', runner_name: 'pitlane-redline-e2', ...o });
  assert.deepEqual(redlineProbe([red()]), { runner: 'pitlane-redline-e2', conclusion: 'success', passed: true });
  assert.equal(redlineProbe([red({ conclusion: 'failure' })]).passed, false);
  assert.equal(redlineProbe([red({ status: 'in_progress', conclusion: null })]).passed, false);
  assert.equal(redlineProbe([{ ...red(), name: 'review / redline' }]).passed, false, 'a review is not the probe');
  for (const runner_name of ['pool-e2', 'redline-e1', 'pitlane-redline-1', 'pitlane-redline-e1-old', null]) assert.equal(redlineProbe([red({ runner_name })]).passed, false, String(runner_name));
  assert.deepEqual(redlineProbe(undefined), { runner: null, conclusion: null, passed: false });
});
