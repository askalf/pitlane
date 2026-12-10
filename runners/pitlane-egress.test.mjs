// node --test runners/pitlane-egress.test.mjs
// The egress proxy (pitlane-egress.mjs): its allowlist, its reading of a request, its judgement of a
// name's addresses, and whole connections on a real socket pair, with the name lookup and the
// upstream connection replaced by stand-ins, so no test reaches the network.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LINGER_MS, MAX_HEAD, NET, NOT_PUBLIC, allowed, handle, hostName, judgeAddresses, parseAllow, parseConnect, publicAddress } from './pitlane-egress.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

test('a host name is lower-case labels, two or more, never an address', () => {
  for (const h of ['github.com', 'registry.npmjs.org', 'a-b.c9.example', 'x.io']) assert.ok(hostName(h), h);
  for (const h of ['localhost', 'GitHub.com', '1.2.3.4', '10.0.0.1', '::1', 'a..b', '-a.com', 'a-.com', 'a.123', 'a_b.com', '', 'a.b/c', `${'a'.repeat(64)}.com`]) {
    assert.ok(!hostName(h), h);
  }
});

test('the allowlist: names as they are, a leading dot for the names below a domain, a bad line allows nothing', () => {
  const list = parseAllow('# registries\ngithub.com\n.githubusercontent.com   # release assets\n\nregistry.npmjs.org\n');
  assert.ok(allowed(list, 'github.com'));
  assert.ok(allowed(list, 'objects.githubusercontent.com'));
  assert.ok(allowed(list, 'a.b.githubusercontent.com'));
  assert.ok(!allowed(list, 'githubusercontent.com'), 'the domain itself is not below itself');
  assert.ok(!allowed(list, 'evilgithubusercontent.com'));
  assert.ok(!allowed(list, 'api.github.com'), 'a name is not its subdomains');
  assert.ok(!allowed(list, 'github.com.evil.example'));
  for (const bad of ['github.com/path\n', '*.github.com\n', '1.2.3.4\n', 'localhost\n', '..github.com\n']) assert.throws(() => parseAllow(bad), /not a host name/, bad);
  assert.deepEqual([...parseAllow('').names], []);
});

test('a request: CONNECT to a name on port 443, anything else refused with its status', () => {
  assert.deepEqual(parseConnect('CONNECT GitHub.com:443 HTTP/1.1\r\nHost: github.com:443'), { host: 'github.com' });
  assert.deepEqual(parseConnect('CONNECT pypi.org:443 HTTP/1.0'), { host: 'pypi.org' });
  for (const [head, status] of [
    ['GET http://github.com/ HTTP/1.1', 400], ['CONNECT github.com HTTP/1.1', 400], ['CONNECT github.com:443', 400],
    ['CONNECT github.com:443 HTTP/2', 400], ['connect github.com:443 HTTP/1.1', 400], ['CONNECT a/b.com:443 HTTP/1.1', 400],
    ['CONNECT github.com:22 HTTP/1.1', 403], ['CONNECT github.com:4430 HTTP/1.1', 403], ['CONNECT 140.82.112.3:443 HTTP/1.1', 403],
    ['CONNECT [::1]:443 HTTP/1.1', 403], ['CONNECT localhost:443 HTTP/1.1', 403],
  ]) assert.throws(() => parseConnect(head), (e) => e.status === status, head);
});

test('an address is public unicast or refused', () => {
  for (const ip of ['140.82.112.3', '104.16.0.1', '8.8.8.8', '2606:4700::6810:1', '2a01:4f8:c17:1::1', '2001:4860:4860::8888', '2001:200::1', '1.1.1.1', '223.255.255.255']) assert.ok(publicAddress(ip), ip);
  for (const ip of [
    '127.0.0.1', '127.0.0.53', '0.0.0.0', '10.1.2.3', '172.17.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1',
    '224.0.0.1', '255.255.255.255', '192.0.2.1', '198.18.0.1', '::1', '::', 'fe80::1', 'fc00::1', 'fd12::1', 'ff02::1', '::ffff:127.0.0.1',
    '::ffff:8.8.8.8', '2001:db8::1', '2001:0:1::1', '2002:7f00:1::1', '64:ff9b::7f00:1', 'not-an-ip', '',
    '3fff::1', '3fff:fff::1', '2001:2::1', '2001:10::1', '2001:1ff:ffff::1', '4000::1', 'c000::1', '198.51.100.7', '203.0.113.9', '192.88.99.1',
  ]) assert.ok(!publicAddress(ip), ip);
});

test('a name\'s addresses: all public, or the connection is refused', () => {
  assert.deepEqual(judgeAddresses([{ address: '140.82.112.3', family: 4 }, { address: '2606:4700::1', family: 6 }]), { addresses: ['140.82.112.3', '2606:4700::1'] });
  assert.match(judgeAddresses([]).refuse, /no address/);
  assert.match(judgeAddresses([{ address: '140.82.112.3' }, { address: '127.0.0.1' }]).refuse, /not public/);
});

/** A real client connection to `handle`, with stand-ins for the allowlist and the lookup, and an echo server on loopback for the upstream. */
async function through(send, { allow = 'github.com\n', addresses = [{ address: '140.82.112.3', family: 4 }], upstream = 'answers', headMs = 2000, idleMs = 60_000 } = {}) {
  const lines = []; const reached = [];
  const echo = createServer((s) => s.pipe(s));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const echoPort = echo.address().port;
  if (upstream !== 'answers') await new Promise((r) => echo.close(r));
  const net = {
    readAllow: () => { if (allow instanceof Error) throw allow; return allow; },
    resolve: async () => { if (addresses instanceof Error) throw addresses; return addresses; },
    connect: (address, port) => { reached.push(`${address}:${port}`); return createConnection(echoPort, '127.0.0.1'); },
    log: (l) => lines.push(l),
  };
  const server = createServer((c) => handle(c, { net, headMs, idleMs }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const c = createConnection(server.address().port, '127.0.0.1');
  let got = '';
  c.on('data', (d) => { got += d.toString('latin1'); });
  c.on('error', () => {});
  await new Promise((r) => c.once('connect', r));
  if (send !== null) c.write(send);
  await new Promise((r) => { c.once('close', r); setTimeout(r, Math.max(500, headMs + 300)); });
  c.destroy(); server.close(); echo.close();
  return { got, lines, reached };
}

test('the kernel\'s deny list is the proxy\'s own: every prefix of NOT_PUBLIC and no other, the resolver\'s stub the one exception', () => {
  const unit = readFileSync(join(HERE, 'pitlane-egress@.service'), 'utf8');
  const deny = /^IPAddressDeny=(.*)$/m.exec(unit)[1].trim().split(/\s+/);
  assert.deepEqual(deny, [...NOT_PUBLIC]);
  assert.deepEqual(/^IPAddressAllow=(.*)$/m.exec(unit)[1].trim().split(/\s+/), ['127.0.0.53/32', '127.0.0.54/32']);
  for (const want of ['DynamicUser=yes', 'User=pitlane-egress', 'StandardInput=socket', 'LoadCredential=allow:/etc/askalf/egress.allow',
    'ExecStart=/usr/bin/node /opt/askalf/pitlane-egress.mjs --connection', 'NoNewPrivileges=yes', 'CapabilityBoundingSet=', 'ProtectSystem=strict',
    'RuntimeMaxSec=1h', 'Slice=gha-exec.slice', 'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6']) assert.match(unit, new RegExp(`^${want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'), want);
  const socket = readFileSync(join(HERE, 'pitlane-egress@.socket'), 'utf8');
  for (const want of ['ListenStream=/run/pitlane-egress/%i/proxy.sock', 'SocketUser=root', 'SocketGroup=%i', 'SocketMode=0660', 'Accept=yes', 'MaxConnections=8', 'TriggerLimitIntervalSec=0']) {
    assert.match(socket, new RegExp(`^${want}$`, 'm'), want);
  }
  // Each prefix of the list is refused at its first and last address, and the address past it is not refused by it.
  for (const ip of ['0.0.0.0', '10.255.255.255', '100.127.255.255', '172.31.255.255', '198.19.255.255', '255.255.255.255', '1fff:ffff::1', '2001:1ff::1', '3fff:fff:ffff::1']) {
    assert.ok(!publicAddress(ip), ip);
  }
});

test('the allowlist comes from the connection\'s credentials, and without them there is none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-cred-'));
  writeFileSync(join(dir, 'allow'), 'github.com\n');
  assert.equal(NET.readAllow({ CREDENTIALS_DIRECTORY: dir }), 'github.com\n');
  assert.throws(() => NET.readAllow({}), (e) => e.code === 'ENOENT');
  assert.throws(() => NET.readAllow({ CREDENTIALS_DIRECTORY: join(dir, 'none') }), (e) => e.code === 'ENOENT');
  rmSync(dir, { recursive: true, force: true });
});

test('a client that leaves before its tunnel opens still gets its journal line, and nothing stays up', async () => {
  const lines = []; let up = null;
  let resolved;
  const looked = new Promise((r) => { resolved = r; });
  const upstream = createServer(() => {});
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const net = {
    readAllow: () => 'github.com\n',
    resolve: async () => { await looked; return [{ address: '140.82.112.3', family: 4 }]; },
    connect: () => { up = createConnection(upstream.address().port, '127.0.0.1'); up.on('error', () => {}); return up; },
    log: (l) => lines.push(l),
  };
  const server = createServer((c) => { handle(c, { net }).then(() => server.emit('handled')); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const c = createConnection(server.address().port, '127.0.0.1');
    c.on('error', () => {});
    await new Promise((r) => c.once('connect', r));
    c.end('CONNECT github.com:443 HTTP/1.1\r\n\r\n');
    await new Promise((r) => c.once('close', r));
    await new Promise((r) => setTimeout(r, 50));
    resolved();
    await new Promise((r) => { server.once('handled', r); setTimeout(r, 3000).unref(); });
    assert.equal(lines.length, 1, lines.join(' | '));
    assert.match(lines[0], /^github\.com - the client left/);
    assert.ok(up && up.destroyed, 'the connection out was made and dropped');
  } finally {
    up?.destroy();
    server.close(); upstream.close();
  }
});

test('a refused client that keeps its side open is dropped all the same', async () => {
  const server = createServer((c) => handle(c, { net: { ...NET, readAllow: () => 'github.com\n', log: () => {} } }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  // allowHalfOpen: the client's side stays open after the proxy's FIN, so only the proxy can let the
  // connection go; the server's own count says whether it did.
  const c = createConnection({ port: server.address().port, host: '127.0.0.1', allowHalfOpen: true });
  c.on('error', () => {});
  try {
    let got = '';
    c.on('data', (d) => { got += d; });
    await new Promise((r) => c.once('connect', r));
    c.write('CONNECT evil.example:443 HTTP/1.1\r\n\r\n');
    const count = () => new Promise((r) => server.getConnections((e, n) => r(e ? -1 : n)));
    const until = Date.now() + LINGER_MS + 1500;
    let open = await count();
    while (open > 0 && Date.now() < until) { await new Promise((r) => setTimeout(r, 50)); open = await count(); }
    assert.equal(open, 0, 'the proxy let the connection go while the client held its side open');
    assert.ok(!c.destroyed, 'the client never closed');
    assert.match(got, /^HTTP\/1\.1 403 /);
  } finally {
    c.destroy(); server.close();
  }
});

test('a CONNECT to a listed name with public addresses is tunnelled to port 443, with the bytes after the head passed on', async () => {
  const r = await through('CONNECT github.com:443 HTTP/1.1\r\nHost: github.com:443\r\n\r\nHELLO');
  assert.match(r.got, /^HTTP\/1\.1 200 Connection established\r\n\r\nHELLO$/, 'no header after the status line: a tunnel has no Content-Length');
  assert.deepEqual(r.reached, ['140.82.112.3:443']);
  assert.deepEqual(r.lines, ['github.com 200 tunnel']);
});

test('every refusal is an answer, a close, a journal line and no connection out', async () => {
  for (const [why, send, opts, status, line] of [
    ['a name off the list', 'CONNECT evil.example:443 HTTP/1.1\r\n\r\n', {}, 403, /^evil\.example 403 not on the allowlist$/],
    ['another port', 'CONNECT github.com:22 HTTP/1.1\r\n\r\n', {}, 403, /^- 403 a port other than 443$/],
    ['a plain request', 'GET http://github.com/ HTTP/1.1\r\nHost: github.com\r\n\r\n', {}, 400, /^- 400 not a CONNECT request$/],
    ['a private address', 'CONNECT github.com:443 HTTP/1.1\r\n\r\n', { addresses: [{ address: '127.0.0.1', family: 4 }] }, 403, /not public/],
    ['one private address among public ones', 'CONNECT github.com:443 HTTP/1.1\r\n\r\n', { addresses: [{ address: '140.82.112.3' }, { address: '10.0.0.5' }] }, 403, /not public/],
    ['no address', 'CONNECT github.com:443 HTTP/1.1\r\n\r\n', { addresses: [] }, 403, /no address/],
    ['a lookup that fails', 'CONNECT github.com:443 HTTP/1.1\r\n\r\n', { addresses: new Error('ENOTFOUND') }, 502, /did not resolve/],
    ['an upstream that refuses', 'CONNECT github.com:443 HTTP/1.1\r\n\r\n', { upstream: 'refuses' }, 502, /no address answered/],
    ['an allowlist that cannot be read', 'CONNECT github.com:443 HTTP/1.1\r\n\r\n', { allow: Object.assign(new Error('x'), { code: 'ENOENT' }) }, 403, /allowlist cannot be read \(ENOENT\)/],
    ['a garbled allowlist', 'CONNECT github.com:443 HTTP/1.1\r\n\r\n', { allow: 'github.com\n*.npmjs.org\n' }, 403, /allowlist cannot be read/],
    ['a head over the limit', `CONNECT github.com:443 HTTP/1.1\r\nX: ${'a'.repeat(MAX_HEAD)}\r\n\r\n`, {}, 400, /over the size limit/],
    ['no request in time', null, { headMs: 200 }, 400, /no request came in time/],
  ]) {
    const r = await through(send, opts);
    assert.match(r.got, new RegExp(`^HTTP/1\\.1 ${status} `), why);
    assert.equal(r.lines.length, 1, why);
    assert.match(r.lines[0], line, why);
    if (!/upstream that refuses/.test(why)) assert.deepEqual(r.reached, [], why);
  }
});
