// node --test runners/install.test.mjs
// install.sh run as bash with --root into a temporary directory: the layout it writes, the settings
// it writes once and then keeps, the config it refuses, and its file list held to the tree (every
// unit and slice, every module a service imports, every /opt path a unit runs). No root, no systemd.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'install.sh');
const MINIMAL = join(HERE, 'examples', 'minimal');
const posix = (p) => p.replace(/\\/g, '/');
const POSIX_MODES = process.platform !== 'win32';

function run(args) {
  const r = spawnSync('bash', [posix(SCRIPT), ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const staged = () => mkdtempSync(join(tmpdir(), 'pitlane-install-'));
const at = (root, p) => join(root, ...p.split('/').filter(Boolean));

/** The CODE rows of install.sh: [source, destination, mode]. */
function codeRows() {
  const m = /^CODE='\n([\s\S]*?)\n'$/m.exec(readFileSync(SCRIPT, 'utf8'));
  assert.ok(m, 'the CODE list is in install.sh');
  return m[1].split('\n').filter((l) => l.trim()).map((l) => l.trim().split(/\s+/));
}

test('install --root --config: the code, the units and the config at the paths the units name, and the settings in dry mode', () => {
  const root = staged();
  const r = run(['install', '--root', posix(root), '--config', posix(MINIMAL)]);
  assert.equal(r.code, 0, r.err + r.out);
  for (const [src, dst] of codeRows()) {
    assert.ok(existsSync(at(root, dst)), `${dst} installed`);
    assert.equal(readFileSync(at(root, dst), 'utf8'), readFileSync(join(HERE, src), 'utf8'), `${dst} is ${src}`);
  }
  for (const f of ['runners.manifest', 'runners.cpu', 'runners.isolated', 'runners.retired', 'runners.build-allow']) {
    const dst = f === 'runners.manifest' ? 'etc/askalf/gha-runners.manifest' : `etc/askalf/${f}`;
    assert.equal(readFileSync(at(root, dst), 'utf8'), readFileSync(join(MINIMAL, f), 'utf8'), `${dst} is the config's ${f}`);
  }
  assert.ok(!existsSync(at(root, 'etc/askalf/pitlane-build.env')), 'a config without build rows ships no pitlane-build.env');

  const od = readFileSync(at(root, 'etc/askalf/gha-ondemand.env'), 'utf8');
  assert.match(od, /^MODE=dry$/m, 'the dispatcher starts in dry mode');
  assert.match(od, /^HOOK_SECRET=[0-9a-f]{64}$/m, 'a fresh 32-byte webhook secret');
  assert.match(od, /^HOOK_PORT=7311$/m);
  assert.match(od, /^PITLANE_READ_GID=none$/m, 'no reader group: the unit\'s gid 1001 is this host\'s, not yours');
  for (const f of ['gha-repo.env', 'gha-org.env']) {
    const t = readFileSync(at(root, `etc/askalf/${f}`), 'utf8');
    assert.ok(t.split('\n').every((l) => l === '' || l.startsWith('#')), `${f} is written empty: comments only, no token`);
  }
  assert.match(r.out, /\/opt\/askalf\/gha-runners-apply\.sh bootstrap/, 'the next steps name apply by its installed path');
  assert.doesNotMatch(r.out, /^\s+gha-runners-apply\.sh /m, 'never a bare command that is not on PATH');
  const sv = readFileSync(at(root, 'etc/askalf/pitlane-supervisor.env'), 'utf8');
  assert.match(sv, /^PITLANE_MODE=observe$/m);
  assert.match(sv, /^PITLANE_READ_GID=none$/m);
  assert.match(r.out, /Nothing is running yet/);

  if (POSIX_MODES) {
    const mode = (p) => (statSync(at(root, p)).mode & 0o777).toString(8);
    assert.equal(mode('opt/askalf/gha-ephemeral-mint.sh'), '755');
    assert.equal(mode('opt/askalf/gha-ondemand.mjs'), '644');
    assert.equal(mode('etc/systemd/system/gha-ondemand.service'), '644');
    assert.equal(mode('etc/askalf/gha-runners.manifest'), '640');
    assert.equal(mode('etc/askalf/gha-ondemand.env'), '600', 'it holds the webhook secret');
    assert.equal(mode('etc/askalf/pitlane-supervisor.env'), '600');
    assert.equal(mode('etc/askalf/gha-repo.env'), '600', 'a token goes in it');
    assert.equal(mode('etc/askalf/gha-org.env'), '600');
  }
});

/** Two configs from the minimal one: in `a` app-exec-e1 runs and old-exec-e2 is retired; in `b` they have changed places. */
function movedConfigs() {
  const a = staged();
  const b = staged();
  cpSync(MINIMAL, a, { recursive: true });
  cpSync(MINIMAL, b, { recursive: true });
  writeFileSync(join(a, 'runners.retired'), 'old-exec-e2  2026-12-12  retired in a\n');
  for (const f of ['runners.manifest', 'runners.cpu', 'runners.isolated']) writeFileSync(join(b, f), readFileSync(join(MINIMAL, f), 'utf8').replaceAll('app-exec-e1', 'old-exec-e2'));
  // No newline at its end: put before the list the host had, its last line must not run into that list's first.
  writeFileSync(join(b, 'runners.retired'), 'app-exec-e1  2026-12-12  retired in b');
  return { a, b };
}
/** The row names in a manifest or a retired list, as the report reads them: the first word of each line that is no comment. */
const rowNames = (text) => text.split('\n').filter((l) => !/^\s*(#|$)/.test(l)).map((l) => l.trim().split(/\s+/)[0]);
/** A stand-in for mv on PATH: `body` runs for each call, with `real` the mv it stands in for. */
function mvStandIn(body) {
  const bin = staged();
  const real = spawnSync('sh', ['-c', 'command -v mv'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(join(bin, 'mv'), `#!/usr/bin/env bash\nreal='${real}'\n${body}\n`, { mode: 0o755 });
  return { ...process.env, PATH: `${bin}:${process.env.PATH}` };
}

test('rows that change places between the manifest and the retired list are each in one of the two after every file put in place', { skip: POSIX_MODES ? false : 'bash and its stand-ins' }, () => {
  const root = staged();
  const { a, b } = movedConfigs();
  assert.equal(run(['install', '--root', posix(root), '--config', posix(a)]).code, 0);
  const manifest = at(root, 'etc/askalf/gha-runners.manifest');
  const retired = at(root, 'etc/askalf/runners.retired');
  // After each of the two files is put in place, the stand-in keeps what both hold at that moment.
  const seen = join(staged(), 'seen');
  const env = mvStandIn(`"$real" "$@" || exit $?
case "\${@: -1}" in
  '${posix(manifest)}'|'${posix(retired)}') { cat -- '${posix(manifest)}'; echo; cat -- '${posix(retired)}'; echo; echo ==; } >> '${posix(seen)}' ;;
esac`);
  const r = spawnSync('bash', [posix(SCRIPT), 'install', '--root', posix(root), '--config', posix(b)], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const moments = readFileSync(seen, 'utf8').split('\n==\n').filter((m) => m.trim()).map(rowNames);
  assert.equal(moments.length, 3, 'the list with both sets of rows, the manifest, the list as the config has it');
  for (const [i, names] of moments.entries()) {
    assert.ok(names.includes('app-exec-e1'), `the row being retired, after file ${i + 1}: ${names}`);
    assert.ok(names.includes('old-exec-e2'), `the row brought back, after file ${i + 1}: ${names}`);
  }
  assert.equal(readFileSync(manifest, 'utf8'), readFileSync(join(b, 'runners.manifest'), 'utf8'));
  assert.equal(readFileSync(retired, 'utf8'), readFileSync(join(b, 'runners.retired'), 'utf8'), 'the list ends as the config has it');
  assert.deepEqual(r.stdout.split('\n').filter((l) => l.includes('runners.retired')), ['  changed  /etc/askalf/runners.retired'], 'put in place twice, said once');
  assert.match(r.stdout, /\(4 changed\)/, 'the manifest, the two lists beside it and the retired list, counted once');
});

test('a retired list that is new or changed is said and counted once, whichever of its two puts wrote the last bytes', { skip: POSIX_MODES ? false : 'bash and its stand-ins' }, () => {
  const root = staged();
  const cfg = staged();
  cpSync(MINIMAL, cfg, { recursive: true });
  // The host's list has no line in it, so the list put in before the manifest is already the config's.
  writeFileSync(join(cfg, 'runners.retired'), '');
  assert.equal(run(['install', '--root', posix(root), '--config', posix(cfg)]).code, 0);
  writeFileSync(join(cfg, 'runners.retired'), 'old-exec-e2  2026-12-12  the first row retired here\n');
  const r = run(['install', '--root', posix(root), '--config', posix(cfg)]);
  assert.equal(r.code, 0, r.err + r.out);
  assert.deepEqual(r.out.split('\n').filter((l) => l.includes('runners.retired')), ['  changed  /etc/askalf/runners.retired']);
  assert.match(r.out, /config:\n {2}changed {2}\/etc\/askalf\/runners\.retired\n {2}\(1 changed\)/);
  assert.equal(readFileSync(at(root, 'etc/askalf/runners.retired'), 'utf8'), 'old-exec-e2  2026-12-12  the first row retired here\n');
});

test('on a host with a manifest and no retired list yet, a row being retired is on the list before the manifest is replaced', { skip: POSIX_MODES ? false : 'bash and its stand-ins' }, () => {
  const root = staged();
  const { a, b } = movedConfigs();
  assert.equal(run(['install', '--root', posix(root), '--config', posix(a)]).code, 0);
  const manifest = at(root, 'etc/askalf/gha-runners.manifest');
  const retired = at(root, 'etc/askalf/runners.retired');
  rmSync(retired);
  const seen = join(staged(), 'seen');
  const env = mvStandIn(`"$real" "$@" || exit $?
case "\${@: -1}" in
  '${posix(manifest)}'|'${posix(retired)}') { cat -- '${posix(manifest)}'; echo; cat -- '${posix(retired)}'; echo; echo ==; } >> '${posix(seen)}' ;;
esac`);
  const r = spawnSync('bash', [posix(SCRIPT), 'install', '--root', posix(root), '--config', posix(b)], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const moments = readFileSync(seen, 'utf8').split('\n==\n').filter((m) => m.trim()).map(rowNames);
  assert.equal(moments.length, 3, 'the list, the manifest, and the list as the config has it (no newline at its end)');
  assert.deepEqual(moments[0].sort(), ['app-exec-e1', 'app-exec-e1'], 'the list first: the row is on it and still in the manifest');
  for (const [i, names] of moments.entries()) assert.ok(names.includes('app-exec-e1'), `the row being retired, after file ${i + 1}: ${names}`);
  assert.deepEqual(r.stdout.split('\n').filter((l) => l.includes('runners.retired')), ['  new      /etc/askalf/runners.retired']);
  assert.match(r.stdout, /\(4 changed\)/);
  assert.equal(readFileSync(retired, 'utf8'), readFileSync(join(b, 'runners.retired'), 'utf8'));
});

test('an install that stops before the manifest is in place leaves both rows in the installed files, and the next install finishes', { skip: POSIX_MODES ? false : 'bash and its stand-ins' }, () => {
  const root = staged();
  const { a, b } = movedConfigs();
  assert.equal(run(['install', '--root', posix(root), '--config', posix(a)]).code, 0);
  const manifest = at(root, 'etc/askalf/gha-runners.manifest');
  const retired = at(root, 'etc/askalf/runners.retired');
  const env = mvStandIn(`case "\${@: -1}" in '${posix(manifest)}') exit 1 ;; esac
exec "$real" "$@"`);
  const r = spawnSync('bash', [posix(SCRIPT), 'install', '--root', posix(root), '--config', posix(b)], { encoding: 'utf8', env });
  assert.notEqual(r.status, 0, 'the manifest could not be put in place');
  assert.equal(readFileSync(manifest, 'utf8'), readFileSync(join(a, 'runners.manifest'), 'utf8'), 'the manifest is the old one');
  const names = [...rowNames(readFileSync(manifest, 'utf8')), ...rowNames(readFileSync(retired, 'utf8'))];
  assert.ok(names.includes('app-exec-e1') && names.includes('old-exec-e2'), `both rows are still in an installed file: ${names}`);
  assert.deepEqual(rowNames(readFileSync(retired, 'utf8')).sort(), ['app-exec-e1', 'old-exec-e2'], 'the list holds the rows it had and the rows it gets, each on a line of its own');
  assert.deepEqual(readdirSync(at(root, 'etc/askalf')).filter((f) => f.startsWith('.')), [], 'no temporary file left beside them');
  assert.equal(run(['install', '--root', posix(root), '--config', posix(b)]).code, 0);
  assert.equal(readFileSync(manifest, 'utf8'), readFileSync(join(b, 'runners.manifest'), 'utf8'));
  assert.equal(readFileSync(retired, 'utf8'), readFileSync(join(b, 'runners.retired'), 'utf8'));
});

test('a second run changes nothing it already wrote: the same files say nothing, the settings and their secret are kept', () => {
  const root = staged();
  assert.equal(run(['install', '--root', posix(root), '--config', posix(MINIMAL)]).code, 0);
  const before = readFileSync(at(root, 'etc/askalf/gha-ondemand.env'), 'utf8');
  writeFileSync(at(root, 'etc/askalf/pitlane-supervisor.env'), 'PITLANE_MODE=heal\n');
  writeFileSync(at(root, 'etc/askalf/gha-repo.env'), 'GH_REPO_RUNNER_TOKEN=x\n');
  const r = run(['install', '--root', posix(root), '--config', posix(MINIMAL)]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\(\d+ files, 0 changed\)/);
  assert.doesNotMatch(r.out, /^\s+(new|changed)\s/m, 'nothing new or changed');
  assert.match(r.out, /kept\s+\/etc\/askalf\/gha-ondemand\.env/);
  assert.equal(readFileSync(at(root, 'etc/askalf/gha-ondemand.env'), 'utf8'), before, 'the webhook secret GitHub holds stays valid');
  assert.equal(readFileSync(at(root, 'etc/askalf/pitlane-supervisor.env'), 'utf8'), 'PITLANE_MODE=heal\n', 'an edited settings file is the operator\'s');
  assert.equal(readFileSync(at(root, 'etc/askalf/gha-repo.env'), 'utf8'), 'GH_REPO_RUNNER_TOKEN=x\n', 'a token file once written is never touched');
});

test('a config file is replaced whole: a read while install.sh writes it finds the old file or the new one, never a part', { skip: POSIX_MODES ? false : 'bash and its stand-ins' }, () => {
  const root = staged();
  const cfg = staged();
  cpSync(MINIMAL, cfg, { recursive: true });
  assert.equal(run(['install', '--root', posix(root), '--config', posix(cfg)]).code, 0);
  const list = at(root, 'etc/askalf/runners.isolated');
  const before = readFileSync(list, 'utf8');
  const after = `${before}${'# a comment line, so the new list is longer than the part a reader would see\n'.repeat(40)}`;
  writeFileSync(join(cfg, 'runners.isolated'), after);
  // install as a stand-in: for the list, the file it is given holds only a part of the new list when
  // the list's path is read, as gha-runners-apply.sh would read it at that moment; then the real
  // install runs.
  const bin = staged();
  const reads = join(bin, 'reads');
  const realInstall = spawnSync('sh', ['-c', 'command -v install'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(join(bin, 'install'), `#!/usr/bin/env bash
if [ "$1" != -d ] && [ "\${@: -2:1}" = '${posix(join(cfg, 'runners.isolated'))}' ]; then
  head -c 64 -- "\${@: -2:1}" > "\${@: -1}"
  cat -- '${posix(list)}' > '${posix(reads)}'
fi
exec '${realInstall}' "$@"
`, { mode: 0o755 });
  const r = spawnSync('bash', [posix(SCRIPT), 'install', '--root', posix(root), '--config', posix(cfg)], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.ok(existsSync(reads), 'the stand-in saw the list written');
  assert.equal(readFileSync(reads, 'utf8'), before, 'read while the new list was written: the old list, whole');
  assert.equal(readFileSync(list, 'utf8'), after, 'and the new list, whole, once install.sh is done');
  assert.deepEqual(readdirSync(at(root, 'etc/askalf')).filter((f) => f.startsWith('.')), [], 'no temporary file left beside it');
  assert.equal((statSync(list).mode & 0o777).toString(8), '640');
});

test('without --config it upgrades code and units only, keeping the config on the host; with no config there it refuses', () => {
  const empty = staged();
  const none = run(['install', '--root', posix(empty)]);
  assert.equal(none.code, 1);
  assert.match(none.err, /give one with --config DIR/);
  assert.deepEqual(readdirSync(empty), [], 'nothing written');

  const root = staged();
  assert.equal(run(['install', '--root', posix(root), '--config', posix(MINIMAL)]).code, 0);
  writeFileSync(at(root, 'etc/askalf/runners.cpu'), '# edited on the host\n');
  writeFileSync(at(root, 'opt/askalf/gha-ondemand.mjs'), '// an older copy\n');
  const r = run(['install', '--root', posix(root)]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /changed\s+\/opt\/askalf\/gha-ondemand\.mjs/);
  assert.equal(readFileSync(at(root, 'opt/askalf/gha-ondemand.mjs'), 'utf8'), readFileSync(join(HERE, 'gha-ondemand.mjs'), 'utf8'));
  assert.equal(readFileSync(at(root, 'etc/askalf/runners.cpu'), 'utf8'), '# edited on the host\n', 'the host\'s config is not touched');
});

test('a config missing a required file installs nothing, on a new host or over an installed one', () => {
  const cfg = staged();
  cpSync(MINIMAL, cfg, { recursive: true });
  rmSync(join(cfg, 'runners.retired'));
  const fresh = staged();
  const r = run(['install', '--root', posix(fresh), '--config', posix(cfg)]);
  assert.equal(r.code, 1);
  assert.match(r.err, /has no runners\.retired \(an empty file is fine\); nothing was installed/);
  assert.deepEqual(readdirSync(fresh), [], 'nothing written on a new host');
  // Over an installed host: no code, unit or config file changes.
  const root = staged();
  assert.equal(run(['install', '--root', posix(root), '--config', posix(MINIMAL)]).code, 0);
  writeFileSync(join(cfg, 'runners.cpu'), '# would replace the host\'s\n');
  writeFileSync(at(root, 'opt/askalf/gha-ondemand.mjs'), '// an older copy\n');
  const before = readFileSync(at(root, 'etc/askalf/runners.cpu'), 'utf8');
  assert.equal(run(['install', '--root', posix(root), '--config', posix(cfg)]).code, 1);
  assert.equal(readFileSync(at(root, 'etc/askalf/runners.cpu'), 'utf8'), before, 'the host\'s config is untouched');
  assert.equal(readFileSync(at(root, 'opt/askalf/gha-ondemand.mjs'), 'utf8'), '// an older copy\n', 'and so is its code');
});

test('a config that lists an upstream row brings its allowlist, or nothing is installed', () => {
  const cfg = staged();
  cpSync(MINIMAL, cfg, { recursive: true });
  writeFileSync(join(cfg, 'runners.isolated'), 'app-exec-e1  groups=none runas=your-repo\n');
  const root = staged();
  const r = run(['install', '--root', posix(root), '--config', posix(cfg)]);
  assert.equal(r.code, 1);
  assert.match(r.err, /has no egress\.allow \(an empty file is fine\); nothing was installed/);
  assert.deepEqual(readdirSync(root), [], 'nothing written');
  // An empty list is a choice: it installs, and allows nothing.
  writeFileSync(join(cfg, 'egress.allow'), '');
  const ok = run(['install', '--root', posix(root), '--config', posix(cfg)]);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(readFileSync(at(root, 'etc/askalf/egress.allow'), 'utf8'), '');
  // A config with no upstream row needs none.
  assert.equal(run(['install', '--root', posix(staged()), '--config', posix(MINIMAL)]).code, 0);
});

test('a config that does not hold together installs nothing', () => {
  const cfg = staged();
  cpSync(MINIMAL, cfg, { recursive: true });
  writeFileSync(join(cfg, 'runners.cpu'), '# no line for app-exec-e1\n');
  const root = staged();
  const r = run(['install', '--root', posix(root), '--config', posix(cfg)]);
  assert.equal(r.code, 1);
  assert.match(r.err, /app-exec-e1 is an exec row with no runners\.cpu line/);
  assert.match(r.err, /nothing was installed/);
  assert.deepEqual(readdirSync(root), []);
  const missing = staged();
  cpSync(MINIMAL, missing, { recursive: true });
  assert.equal(run(['install', '--root', posix(missing), '--config', posix(join(missing, 'nope'))]).code, 1, 'a --config that is not a directory');
});

test('usage: an unknown command or option exits 2; check takes no options', () => {
  assert.equal(run([]).code, 2);
  assert.equal(run(['deploy']).code, 2);
  assert.equal(run(['install', '--force']).code, 2);
  assert.equal(run(['check', '--root', '/tmp/x']).code, 2);
  assert.match(run(['--help']).out, /install --config DIR/);
});

test('the file list is the tree: every unit and slice, every module a service imports, every /opt path a unit runs', () => {
  const rows = codeRows();
  const sources = new Set(rows.map(([s]) => s));
  const dests = new Set(rows.map(([, d]) => d));
  for (const f of readdirSync(HERE)) {
    if (/\.(service|slice)$/.test(f)) assert.ok(sources.has(f), `${f} is installed`);
  }
  // The import closure of the three long-running services.
  const seen = new Set();
  const visit = (f) => {
    if (seen.has(f)) return;
    seen.add(f);
    for (const m of readFileSync(join(HERE, f), 'utf8').matchAll(/from '\.\/([\w.-]+\.mjs)'/g)) visit(m[1]);
  };
  for (const f of ['gha-ondemand.mjs', 'pitlane-supervisor.mjs', 'pitlane-public.mjs']) visit(f);
  for (const f of seen) assert.ok(sources.has(f), `${f} (imported by a service) is installed`);
  for (const f of readdirSync(HERE).filter((n) => /\.(service|slice)$/.test(n))) {
    for (const m of readFileSync(join(HERE, f), 'utf8').matchAll(/(\/opt\/askalf\/[\w.-]+\.(?:sh|mjs))/g)) {
      assert.ok(dests.has(m[1]), `${m[1]} (run by ${f}) is installed`);
    }
  }
  for (const [s, d, mode] of rows) {
    assert.ok(existsSync(join(HERE, s)), `${s} exists`);
    assert.match(mode, /^(755|644|640)$/, `${s}: a mode install understands`);
    if (s.endsWith('.sh')) assert.equal(mode, '755', `${s} is run directly`);
    assert.ok(d.startsWith('/opt/askalf/') || d.startsWith('/etc/systemd/system/') || d.startsWith('/etc/askalf/'), `${d}: under a path the units name`);
  }
});
