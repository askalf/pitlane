#!/usr/bin/env node
// Checks a host's runner config as one set: runners.manifest, runners.cpu, runners.isolated,
// runners.retired and runners.build-allow (formats in runners/examples/). gha-runners-apply.sh holds
// a bad row at apply time, on the host; this finds the same mistakes, and the ones only visible across
// files, before a deploy: a retired row still listed, an exec row with no CPU window, an exec row
// left on its tier account (whose group opens every such row's directory), a lane row that would read
// another lane's keys, an account useradd refuses, a build-allow line the guard would never match.
//
//   node runners/runner-config.mjs [dir]   check the five files in dir (default: runners/examples)
//
// Exit 0 when the set is consistent, 1 with one line per problem.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FILES = ['runners.manifest', 'runners.cpu', 'runners.isolated', 'runners.retired', 'runners.build-allow'];

/** The account each row may run as, with the tier it serves (pool_of in gha-runners-apply.sh). */
export const ACCOUNTS = {
  'gha-exec': 'exec',
  'gha-oss': 'exec',
  'gha-oss-read': 'read',
  'gha-oss-write': 'read',
  'gha-redline': 'read',
  root: 'build',
};
/** Accounts whose rows read a lane's key files (root:<account> 0640), so an isolated row keeps that group. */
const LANES = new Set(['gha-oss', 'gha-oss-read', 'gha-oss-write', 'gha-redline']);
/**
 * The label of the job that reads a lane's key files, for a lane whose account also runs other read-tier
 * work: a gha-redline row without the redline label (a fleet status row) takes no Redline job, so it
 * holds no group (groups=none) and reads none of the Redline key files.
 */
const LANE_JOB_LABEL = { 'gha-redline': 'redline' };

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const SCOPE = /^(repo:[A-Za-z0-9-]+\/[A-Za-z0-9._-]+|org:[A-Za-z0-9-]+|pool:[A-Za-z0-9-]+)$/;
const LABELS = /^self-hosted,Linux,X64(,[A-Za-z0-9._-]+)*$/;
const GROUP = /^[a-z_][a-z0-9_-]{0,31}$/;
const ACCOUNT = /^gx-[a-z0-9][a-z0-9-]*$/;

/**
 * A dispatch= branch: the guard's rule characters (letters, digits, `.`, `_`, `/`, `-`; git takes more), and a name git takes as a branch (git
 * check-ref-format's rules for these characters, plus the two git branch refuses: a leading `-` and
 * HEAD). apply's valid_branch asks git itself; runner-config.test.mjs holds the two to one table.
 */
/** Ephemeral org rows that run without dispatch=, each with the one org it is for (gha-runners-apply.sh's REDLINE_UNGUARDED_ROWS, <row>:<org>). */
export const REDLINE_UNGUARDED_ROWS = [['oss-lane-redline-e1', 'sprayberry-code']];

export function isBranchName(b) {
  if (!/^[A-Za-z0-9._/-]+$/.test(b) || b === 'HEAD' || b.startsWith('-')) return false;
  if (b.includes('..') || b.endsWith('.')) return false;
  return b.split('/').every((c) => c !== '' && !c.startsWith('.') && !c.endsWith('.lock'));
}

/** The lines of a config file that carry data: { n, words } with comments and blank lines removed. */
export function rows(text) {
  return text.split('\n').map((l, i) => ({ n: i + 1, raw: l, words: l.replace(/#.*$/, '').trim().split(/\s+/).filter(Boolean) })).filter((r) => r.words.length);
}

/** The five files of dir as text; a missing file reads as empty (apply treats it the same way). */
export function readConfig(dir) {
  return Object.fromEntries(FILES.map((f) => [f, existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '']));
}

/** Every problem of the set, as `<file>:<line>: <what>` (line 0 for a problem of the file as a whole). */
export function configProblems(texts) {
  const out = [];
  const at = (f, n, what) => out.push(`${f}:${n}: ${what}`);

  const manifest = new Map();
  for (const { n, words } of rows(texts['runners.manifest'] ?? '')) {
    const f = 'runners.manifest';
    if (words.length !== 7) { at(f, n, `${words.length} columns, not 7`); continue; }
    const [name, scope, tier, user, dir, labels, mode] = words;
    if (!NAME.test(name)) at(f, n, `${name} is not a runner name`);
    if (manifest.has(name)) at(f, n, `${name} is listed twice`);
    if (!SCOPE.test(scope)) at(f, n, `${name}: scope ${scope} is not repo:<owner>/<repo>, org:<org> or pool:<owner>`);
    if (!['read', 'exec', 'build'].includes(tier)) at(f, n, `${name}: tier ${tier} is not read, exec or build`);
    else if (!Object.hasOwn(ACCOUNTS, user)) at(f, n, `${name}: no unit template runs as ${user}`);
    else if (ACCOUNTS[user] !== tier) at(f, n, `${name}: ${user} serves the ${ACCOUNTS[user]} tier, not ${tier}`);
    if (!dir.startsWith('/')) at(f, n, `${name}: dir ${dir} is not an absolute path`);
    if (!LABELS.test(labels)) at(f, n, `${name}: labels do not start self-hosted,Linux,X64`);
    if (!['ephemeral', 'adopt', 'managed'].includes(mode)) at(f, n, `${name}: mode ${mode} is not ephemeral, adopt or managed`);
    if (mode !== 'ephemeral' && !scope.startsWith('repo:')) at(f, n, `${name}: an ${scope.split(':')[0]} row is ephemeral (JIT) only`);
    if (tier === 'build' && !scope.startsWith('repo:')) at(f, n, `${name}: a build row runs as root, so it serves one repository`);
    manifest.set(name, { n, scope, tier, user, dir, labels, mode });
  }
  if (!manifest.size) at('runners.manifest', 0, 'no rows');

  const retired = new Map();
  for (const { n, words } of rows(texts['runners.retired'] ?? '')) {
    const f = 'runners.retired';
    const [name, day, ...why] = words;
    if (!NAME.test(name)) at(f, n, `${name} is not a runner name`);
    if (retired.has(name)) at(f, n, `${name} is retired twice`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day ?? '') || Number.isNaN(Date.parse(day))) at(f, n, `${name}: ${day ?? '(none)'} is not a YYYY-MM-DD day`);
    if (!why.length) at(f, n, `${name}: no reason`);
    if (manifest.has(name)) at(f, n, `${name} is retired and still in runners.manifest`);
    retired.set(name, n);
  }

  const cpu = new Map();
  for (const { n, words } of rows(texts['runners.cpu'] ?? '')) {
    const f = 'runners.cpu';
    const [name, ...opts] = words;
    if (cpu.has(name)) at(f, n, `${name} is listed twice`);
    if (retired.has(name)) at(f, n, `${name} is retired`);
    else if (!manifest.has(name)) at(f, n, `${name} is not a row of runners.manifest`);
    for (const o of opts) {
      const m = /^(cpus|weight)=(\d+)$/.exec(o);
      if (!m) at(f, n, `${name}: ${o} is not cpus=N or weight=W`);
      else if (m[1] === 'cpus' && Number(m[2]) < 1) at(f, n, `${name}: cpus=${m[2]} is under 1`);
      else if (m[1] === 'weight' && (Number(m[2]) < 1 || Number(m[2]) > 10000)) at(f, n, `${name}: weight=${m[2]} is outside 1..10000`);
    }
    cpu.set(name, n);
  }
  for (const [name, r] of manifest) if (r.tier === 'exec' && !cpu.has(name)) at('runners.manifest', r.n, `${name} is an exec row with no runners.cpu line`);

  const isolated = new Map();
  const accounts = new Map();
  for (const { n, words } of rows(texts['runners.isolated'] ?? '')) {
    const f = 'runners.isolated';
    const [name, ...opts] = words;
    if (isolated.has(name)) at(f, n, `${name} is listed twice`);
    if (retired.has(name)) at(f, n, `${name} is retired`);
    else if (!manifest.has(name)) at(f, n, `${name} is not a row of runners.manifest`);
    else if (manifest.get(name).user === 'root') at(f, n, `${name} runs as root and cannot be isolated`);
    let groups = null;
    let account = `gx-${name}`;
    let accountWords = 0;
    let dispatchWords = 0;
    // One run account word: the broker refuses a row with two.
    if (opts.filter((o) => o === 'runas' || o.startsWith('runas=')).length > 1) at(f, n, `${name}: more than one of runas and runas=`);
    for (const o of opts) {
      const up = /^runas=(.*)$/.exec(o);
      if (up) {
        // An upstream row (docs/run-accounts.md, "Upstream rows"): its run account runs code from outside,
        // with the egress proxy for a command asked with --net. The broker refuses any row but an ephemeral
        // one of the named repository's owner (or of that repository alone) in its own directory, and a
        // build-lane row, whose checkout must not reach the network; this says so first.
        const r = manifest.get(name);
        const scopeRepo = /^repo:[^/]+\/(.+)$/.exec(r?.scope ?? '')?.[1];
        if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(up[1]) || up[1] === '.' || up[1] === '..') at(f, n, `${name}: runas= names no repository`);
        else if (r && r.mode !== 'ephemeral') at(f, n, `${name}: runas= is for an ephemeral row`);
        else if (r && !/^org:[^/]+$/.test(r.scope) && scopeRepo !== up[1]) at(f, n, `${name}: runas=${up[1]} needs an org: row or a repo: row of ${up[1]}`);
        else if (r && (opts.includes('groups=gha-buildlane') || opts.includes('groups=gha-runas') || r.labels.split(',').some((l) => l.toLowerCase().endsWith('-buildlane')))) at(f, n, `${name}: runas= is not for a build-lane row`);
        else if (r && r.dir !== `/srv/gha/${name}`) at(f, n, `${name}: runas= needs the row's own directory, /srv/gha/${name}`);
        continue;
      }
      if (o === 'runas') {
        // A run account (docs/run-accounts.md): apply holds a row it cannot serve, so this says so first.
        const r = manifest.get(name);
        const repo = /^repo:[^/]+\/(.+)$/.exec(r?.scope ?? '')?.[1] ?? '';
        if (r && r.mode !== 'ephemeral') at(f, n, `${name}: runas is for an ephemeral row`);
        // The broker binds the build workflow's checkout (work/.git read-only); another lane's
        // checkout lies elsewhere in the workspace, so only a build-lane row may have one yet.
        else if (r && !/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(repo)) at(f, n, `${name}: runas needs a repo: row, whose workspace is one repository's`);
        else if (r && !r.labels.split(',').includes(`${repo}-buildlane`)) at(f, n, `${name}: runas is for a build-lane row (label ${repo}-buildlane) for now`);
        else if (r && r.dir !== `/srv/gha/${name}`) at(f, n, `${name}: runas needs the row's own directory, /srv/gha/${name}`);
        continue;
      }
      if (o === 'review') {
        // The review door (docs/run-accounts.md): the broker refuses any row but an ephemeral one of
        // one repository in its own directory, and a build-lane row (its label, or the build lane's key
        // file group), which holds no fix; this says so first. runas alone does not make a build-lane row.
        const r = manifest.get(name);
        const repo = /^repo:[^/]+\/(.+)$/.exec(r?.scope ?? '')?.[1] ?? '';
        if (r && r.mode !== 'ephemeral') at(f, n, `${name}: review is for an ephemeral row`);
        else if (r && !/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(repo)) at(f, n, `${name}: review needs a repo: row, of one repository`);
        else if (r && (opts.includes('groups=gha-buildlane') || r.labels.split(',').includes(`${repo}-buildlane`))) at(f, n, `${name}: review is not for a build-lane row, which holds no fix`);
        else if (r && r.dir !== `/srv/gha/${name}`) at(f, n, `${name}: review needs the row's own directory, /srv/gha/${name}`);
        continue;
      }
      const d = /^dispatch=(.*)$/.exec(o);
      if (d) {
        // A Redline row that runs only the workflow_dispatch of its repository's redline.yml on this
        // branch (the job-start guard, docs/isolation.md): apply holds a row it cannot describe.
        const r = manifest.get(name);
        if (++dispatchWords === 2) at(f, n, `${name}: dispatch= is given twice`);
        if (!isBranchName(d[1])) at(f, n, `${name}: dispatch=${d[1]} is not a branch name`);
        else if (opts.includes('runas') || opts.includes('groups=gha-buildlane') || opts.includes('groups=gha-runas')) at(f, n, `${name}: dispatch= is not for a build-lane row`);
        else if (r && !/^repo:[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(r.scope)) at(f, n, `${name}: dispatch= needs a repo: row, of one repository`);
        // Whether a row without the label or the list's gha-redline is a Redline row can depend on its
        // account's groups on the host, which only apply sees: apply refuses the word on a row that is not.
        else if (r && r.mode !== 'ephemeral') at(f, n, `${name}: dispatch= is for an ephemeral row`);
        continue;
      }
      const m = /^(groups|account)=(.*)$/.exec(o);
      if (!m) at(f, n, `${name}: ${o} is not groups=, account=, dispatch=, runas, runas= or review`);
      else if (m[1] === 'groups') {
        // apply reads the first; a second is refused rather than read two ways.
        if (groups !== null) { at(f, n, `${name}: groups= is given twice`); continue; }
        groups = m[2];
        if (groups !== 'none' && !GROUP.test(groups)) at(f, n, `${name}: groups=${groups} is not a group name`);
        // apply gives the Redline metadata token's group itself, to a Redline row with its rule only.
        if (groups === 'gha-redline-meta') at(f, n, `${name}: groups=gha-redline-meta is given by apply alone, to a Redline row with its rule`);
      } else {
        account = m[2];
        // apply takes the first and counts the last: one identity per row, or the two disagree.
        if (++accountWords === 2) at(f, n, `${name}: account= is given twice`);
      }
    }
    if (account.length > 32) at(f, n, `${name}: account ${account} is over useradd's 32 characters; give the row an account= word`);
    if (!ACCOUNT.test(account)) at(f, n, `${name}: account ${account} is not a gx- account name`);
    if (accounts.has(account)) at(f, n, `${name}: account ${account} is also ${accounts.get(account)}'s`);
    accounts.set(account, name);
    isolated.set(name, { n, groups, dispatch: dispatchWords > 0, keyrow: opts.includes('runas') || opts.some((o) => o.startsWith('runas=')) || groups === 'gha-buildlane' || groups === 'gha-runas' });
  }
  // A Redline row (labelled redline, run as gha-redline, or given groups=gha-redline) runs only its
  // review's dispatch, and only as an ephemeral row: apply fails for one without its dispatch= word. Org rows
  // named in REDLINE_UNGUARDED_ROWS are the known exception (gha-runners-apply.sh).
  for (const [name, r] of manifest) {
    const iso = isolated.get(name);
    // The group the row's unit gets: an isolated row's groups= (none: no group), else its tier account's.
    const group = !iso || r.mode !== 'ephemeral' || iso.groups === null ? r.user : iso.groups === 'none' ? '' : iso.groups;
    const red = r.labels.toLowerCase().split(',').includes('redline') || group === 'gha-redline';
    if (!red) continue;
    if (r.mode !== 'ephemeral') { at('runners.manifest', r.n, `${name} is a Redline row, which runs only as an ephemeral row (its listener checks its rule at every start)`); continue; }
    if (iso?.dispatch) continue;
    const labelled = r.labels.toLowerCase().split(',').includes('redline');
    // A gha-redline row without the label has its own problem already (give it groups=none).
    if (iso && !labelled && r.user === 'gha-redline') continue;
    if (iso && REDLINE_UNGUARDED_ROWS.some(([row, org]) => row === name && r.scope === `org:${org}`)) {
      // Never a build-lane, runas or runas= row (apply's isolated_keyrow and isolated_runas).
      if (iso.keyrow) at('runners.isolated', iso.n, `${name} is in REDLINE_UNGUARDED_ROWS and is never a build-lane or runas row`);
      continue;
    }
    if (!iso) at('runners.manifest', r.n, `${name} is a Redline row: list it in runners.isolated with dispatch=<its default branch>`);
    else at('runners.isolated', iso.n, `${name} is a Redline row and needs dispatch=<its default branch>`);
  }
  for (const [name, r] of manifest) {
    const iso = isolated.get(name);
    if (r.user === 'gha-exec') {
      if (!iso) at('runners.manifest', r.n, `${name} runs as gha-exec, whose group opens every unisolated exec row's directory: list it in runners.isolated`);
      else if (iso.groups === 'gha-exec' || iso.groups === null) at('runners.isolated', iso.n, `${name} keeps gha-exec's group: give it groups=none or its lane's group`);
    } else if (LANES.has(r.user)) {
      const job = LANE_JOB_LABEL[r.user];
      const keyless = job && !r.labels.toLowerCase().split(',').includes(job);
      if (!iso) at('runners.manifest', r.n, `${name} runs as ${r.user}, whose group opens every unisolated ${r.user} row's directory: list it in runners.isolated`);
      else if (keyless && iso.groups !== 'none') at('runners.isolated', iso.n, `${name} takes no ${job} job, so it reads none of ${r.user}'s key files: give it groups=none`);
      else if (!keyless && iso.groups !== r.user) at('runners.isolated', iso.n, `${name} reads ${r.user}'s key files: give it groups=${r.user}`);
    }
  }

  const allowed = new Set();
  for (const { n, raw, words } of rows(texts['runners.build-allow'] ?? '')) {
    const f = 'runners.build-allow';
    // The guard matches a line only when it is exactly three fields with no CR, so anything else is a
    // line that allows nothing.
    if (raw.includes('\r')) { at(f, n, 'a CR: the guard matches no job on this line'); continue; }
    if (words.length !== 3) { at(f, n, `${words.length} fields, not <owner/repo> <branch> <file>`); continue; }
    const [repo, branch, file] = words;
    if (!REPO.test(repo)) at(f, n, `${repo} is not an owner/repo`);
    if (!/^[A-Za-z0-9._/-]+$/.test(branch)) at(f, n, `${branch} is not a branch name`);
    if (!/^[A-Za-z0-9._-]+\.ya?ml$/.test(file)) at(f, n, `${file} is not a workflow file name`);
    if (allowed.has(words.join(' '))) at(f, n, `${words.join(' ')} is listed twice`);
    allowed.add(words.join(' '));
  }
  return out;
}

function main(argv) {
  const dir = resolve(argv[0] ?? join(dirname(fileURLToPath(import.meta.url)), 'examples'));
  const problems = configProblems(readConfig(dir));
  for (const p of problems) console.error(p);
  const n = problems.length;
  console.log(`${dir}: ${n ? `${n} problem${n === 1 ? '' : 's'}` : 'consistent'}`);
  return problems.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
