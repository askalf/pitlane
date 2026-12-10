// pitlane-egress: the egress proxy for an upstream row's run account (docs/run-accounts.md, "Upstream rows").
//
//   node pitlane-egress.mjs --connection     one connection (fd 0), as a dynamic user, started by
//                                            pitlane-egress@<run account>.socket (Accept=yes) through pitlane-egress@.service
//
// A command the run account broker runs with `--net` reaches this proxy and nothing else: its unit
// has no network of its own, and a forwarder on the unit's loopback hands each connection to its run
// account's own socket, which only that account and root may connect to. systemd starts one process
// per connection and caps each socket's at 8, so no row's connections count against another's. One
// request per connection:
// `CONNECT <host>:443 HTTP/1.1` and its headers, within MAX_HEAD bytes and HEAD_MS. The host must be
// a name on the allowlist (handed over by systemd at the connection's start, LoadCredential=allow);
// the proxy resolves it, and connects only when every address the name gives is public unicast, to
// one of those addresses on port 443. Then `200` and the bytes both ways, never read. Anything else
// is answered with a status and closed. One journal line per connection says the host and the answer.
import { lookup } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { connect as tcpConnect, isIP, Socket } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The allowlist's name among the connection's credentials (the unit's LoadCredential=allow:/etc/askalf/egress.allow). */
export const ALLOW_CREDENTIAL = 'allow';
export const MAX_HEAD = 8 * 1024;
export const HEAD_MS = 10_000;
export const CONNECT_MS = 10_000;
/** A tunnel that carries nothing either way for this long is closed. */
export const IDLE_MS = 5 * 60_000;
/** After a refusal, how long the answer has to reach the client before the connection is dropped. */
export const LINGER_MS = 1000;
export const PORT = 443;

const LABEL = '[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?';
const NAME = new RegExp(`^(?=.{1,253}$)${LABEL}(\\.${LABEL})+$`);

/** A host name the proxy takes: lower case, two labels or more, the last not all digits, no IP literal. Pure. */
export function hostName(s) {
  const h = String(s);
  return NAME.test(h) && !/^\d+$/.test(h.slice(h.lastIndexOf('.') + 1)) && !isIP(h);
}

/**
 * The allowlist's text as { names, below }: names allowed as they are, and domains whose names below
 * them are allowed. A `#` and what follows it on a line is dropped; a line of any other shape throws,
 * so a list cut short or garbled allows nothing. Pure.
 */
export function parseAllow(text) {
  const names = new Set(); const below = [];
  for (const raw of String(text).split('\n')) {
    const l = raw.replace(/#.*$/, '').trim();
    if (!l) continue;
    if (l.startsWith('.') && hostName(l.slice(1))) below.push(l);
    else if (hostName(l)) names.add(l);
    else throw new Error('the egress allowlist has a line that is not a host name');
  }
  return { names, below };
}

/** Whether `host` is on the parsed allowlist. Pure. */
export function allowed({ names, below }, host) {
  return names.has(host) || below.some((d) => host.endsWith(d));
}

/**
 * The request head's first line as { host }; throws { status } on anything else: 400 for a line
 * that is no CONNECT, 403 for a port other than 443 or a host that is not a name. Pure.
 */
export function parseConnect(head) {
  const line = String(head).split('\r\n', 1)[0];
  const m = /^CONNECT ([^\s/]+):(\d{1,5}) HTTP\/1\.[01]$/.exec(line);
  if (!m) throw Object.assign(new Error('not a CONNECT request'), { status: 400 });
  const host = m[1].toLowerCase();
  if (Number(m[2]) !== PORT) throw Object.assign(new Error('a port other than 443'), { status: 403 });
  if (!hostName(host)) throw Object.assign(new Error('not a host name'), { status: 403 });
  return { host };
}

const v4 = (ip) => ip.split('.').reduce((n, o) => n * 256 + Number(o), 0);
/**
 * Every address that is not public unicast, as prefixes: IPv4's special ranges, and in IPv6 all
 * outside 2000::/3 and the special ranges inside it. publicAddress decides by it; the service's
 * IPAddressDeny= lists exactly these (pitlane-egress.test.mjs holds the two together).
 */
export const NOT_PUBLIC = Object.freeze([
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24',
  '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24',
  '224.0.0.0/4', '240.0.0.0/4',
  '::/3', '4000::/2', '8000::/1', '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20',
]);

/** The 16 bytes of an IPv6 address in its text form, or null. Pure. */
function v6bytes(ip) {
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const words = (s) => (s ? s.split(':') : []);
  let head = words(halves[0]); let tail = halves.length === 2 ? words(halves[1]) : [];
  const last = (tail.length ? tail : head).at(-1) ?? '';
  const embedded = last.includes('.') ? last : null;
  if (embedded) {
    if (isIP(embedded) !== 4) return null;
    const n = v4(embedded);
    const pair = [(n >>> 16).toString(16), (n & 0xffff).toString(16)];
    if (tail.length) tail = [...tail.slice(0, -1), ...pair]; else head = [...head.slice(0, -1), ...pair];
  }
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return null;
  const all = [...head, ...Array(halves.length === 2 ? fill : 0).fill('0'), ...tail];
  if (!all.every((w) => /^[0-9a-f]{1,4}$/i.test(w))) return null;
  return all.flatMap((w) => { const n = parseInt(w, 16); return [n >> 8, n & 0xff]; });
}

/** Whether the 4 or 16 bytes `b` fall inside `prefix` (text, a/bits) of the same family. Pure. */
function inPrefix(b, prefix) {
  const [addr, bits] = prefix.split('/');
  const p = isIP(addr) === 4 ? addr.split('.').map(Number) : v6bytes(addr);
  if (!p || p.length !== b.length) return false;
  for (let i = 0, left = Number(bits); left > 0; i++, left -= 8) {
    const mask = left >= 8 ? 0xff : (0xff << (8 - left)) & 0xff;
    if ((b[i] & mask) !== (p[i] & mask)) return false;
  }
  return true;
}

/**
 * Whether an address is public unicast: outside every prefix of NOT_PUBLIC. That leaves IPv4 outside
 * the loopback, private, shared, link-local, documentation, benchmark, multicast and reserved ranges,
 * and IPv6 inside 2000::/3 outside its protocol assignments (2001::/23, Teredo among them), its
 * documentation ranges and 6to4, which carries an IPv4 address of its own. An IPv4-mapped IPv6
 * address is outside 2000::/3, so not public here. Pure.
 */
export function publicAddress(ip) {
  const family = isIP(String(ip));
  const b = family === 4 ? String(ip).split('.').map(Number) : family === 6 ? v6bytes(String(ip)) : null;
  if (!b) return false;
  return !NOT_PUBLIC.some((p) => inPrefix(b, p));
}

/** The host's addresses, as { addresses } to try in order, or { refuse } with the reason: none, or any that is not public. */
export function judgeAddresses(addresses) {
  const list = addresses.map((a) => (typeof a === 'string' ? a : a.address));
  if (!list.length) return { refuse: 'the name has no address' };
  if (!list.every(publicAddress)) return { refuse: 'the name has an address that is not public' };
  return { addresses: list };
}

const REASON = { 200: 'Connection established', 400: 'Bad Request', 403: 'Forbidden', 502: 'Bad Gateway', 504: 'Gateway Timeout' };
// A 200 to CONNECT starts the tunnel and carries no Content-Length (RFC 9110, 9.3.6); a refusal has an empty body.
const answer = (status) => (status === 200
  ? `HTTP/1.1 200 ${REASON[200]}\r\n\r\n`
  : `HTTP/1.1 ${status} ${REASON[status]}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);

/** What the proxy reads and reaches: replaced in tests. */
export const NET = {
  /** The allowlist systemd handed over; with no credentials directory there is no list, and nothing is allowed. */
  readAllow: (env = process.env) => {
    if (!env.CREDENTIALS_DIRECTORY) throw Object.assign(new Error('no credentials directory'), { code: 'ENOENT' });
    return readFileSync(join(env.CREDENTIALS_DIRECTORY, ALLOW_CREDENTIAL), 'utf8');
  },
  resolve: async (host) => lookup(host, { all: true, verbatim: true }),
  connect: (address, port) => tcpConnect({ host: address, port }),
  // stderr: the journal under the unit, and never the connection, whatever fd 1 is.
  log: (line) => process.stderr.write(`${line}\n`),
};

/** Connects to the first of `addresses` that answers within `ms`; resolves the socket, or null. */
async function reach(addresses, net, ms) {
  for (const address of addresses) {
    const s = net.connect(address, PORT);
    const ok = await new Promise((res) => {
      const t = setTimeout(() => { s.destroy(); res(false); }, ms);
      s.once('connect', () => { clearTimeout(t); res(true); });
      s.once('error', () => { clearTimeout(t); res(false); });
    });
    if (ok) return s;
    s.destroy();
  }
  return null;
}

/**
 * One client connection: the request head, the allowlist, the name's addresses, the tunnel. Resolves
 * once the connection is answered or the tunnel is up. Every failure is an answer and a close.
 */
export function handle(client, { net = NET, headMs = HEAD_MS, connectMs = CONNECT_MS, idleMs = IDLE_MS } = {}) {
  return new Promise((done) => {
    let buf = Buffer.alloc(0); let over = false; let host = '-';
    const refuse = (status, why) => {
      if (over) return;
      over = true; clearTimeout(late); client.off('data', onData);
      net.log(`${host} ${status} ${why}`);
      // The answer, then the connection goes, whether or not the client ever closes its side.
      if (!client.destroyed) client.end(answer(status), () => client.destroy());
      setTimeout(() => client.destroy(), LINGER_MS).unref();
      client.resume();
      done();
    };
    client.on('error', () => client.destroy());
    const late = setTimeout(() => refuse(400, 'no request came in time'), headMs);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) { if (buf.length > MAX_HEAD) refuse(400, 'the request head is over the size limit'); return; }
      if (end + 4 > MAX_HEAD) return refuse(400, 'the request head is over the size limit');
      clearTimeout(late); client.off('data', onData); client.pause();
      const rest = buf.subarray(end + 4);
      let req;
      try { req = parseConnect(buf.subarray(0, end).toString('latin1')); } catch (e) { return refuse(e.status ?? 400, e.message); }
      host = req.host;
      let list;
      try { list = parseAllow(net.readAllow()); } catch (e) { return refuse(403, `the allowlist cannot be read (${e.code || e.message})`); }
      if (!allowed(list, host)) return refuse(403, 'not on the allowlist');
      net.resolve(host).then((got) => {
        const judged = judgeAddresses(got);
        if (judged.refuse) return refuse(403, judged.refuse);
        return reach(judged.addresses, net, connectMs).then((up) => {
          if (!up) return refuse(502, 'no address answered');
          if (client.destroyed) { up.destroy(); over = true; net.log(`${host} - the client left before the tunnel`); return done(); }
          over = true;
          net.log(`${host} 200 tunnel`);
          up.on('error', () => client.destroy());
          up.on('close', () => client.destroy());
          client.on('close', () => up.destroy());
          up.setTimeout(idleMs, () => { up.destroy(); client.destroy(); });
          client.write(answer(200));
          if (rest.length) up.write(rest);
          client.pipe(up); up.pipe(client);
          client.resume();
          done();
        });
      }, () => refuse(502, 'the name did not resolve'));
    };
    client.on('data', onData);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== '--connection') { process.stderr.write('usage: pitlane-egress.mjs --connection\n'); process.exit(2); }
  // fd 0 is the connection (StandardInput=socket, Accept=yes); the process ends with it.
  handle(new Socket({ fd: 0, readable: true, writable: true }));
}
