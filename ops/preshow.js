// ─── One-button pre-show health check ─────────────────────────────────────────
//
// Everything a show night depends on, checked at once in parallel, each with a
// hard timeout so one hung tool can never stall the report. Read-only: nothing
// here starts, stops, pairs or plays anything.
//
// Each check returns { name, ok, detail } where ok is true / false / null
// (null = not applicable on this machine, e.g. Linux tools on the Windows
// laptop). Machine-specific checks come in through `extra` from the server,
// which knows the live objects (Lily, whisper, Llama, the yard speaker).

'use strict';

const os = require('os');
const { execFile } = require('child_process');

const CMD_TIMEOUT_MS = 8000;
const NET_TIMEOUT_MS = 5000;

function run(bin, args) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: CMD_TIMEOUT_MS, maxBuffer: 1 << 20 }, (err, out, errOut) => {
      if (err && err.code === 'ENOENT') return resolve({ ok: false, out: `${bin} not installed` });
      if (err && err.killed) return resolve({ ok: false, out: `${bin} timed out after ${CMD_TIMEOUT_MS / 1000} s` });
      resolve({ ok: !err, out: String(out || errOut || (err && err.message) || '').trim() });
    });
  });
}

const firstLines = (s, n = 6) => String(s || '').split('\n').filter(l => l.trim()).slice(0, n).join('\n');

// Linux tools the show leans on. Each detail is trimmed to what a person
// actually reads at a glance before guests arrive.
const LINUX_CHECKS = [
  ['Bluetooth adapters', 'bluetoothctl', ['list'], (o) => /Controller/.test(o), (o) => firstLines(o)],
  ['Audio outputs (PipeWire)', 'wpctl', ['status'], (o) => /Sinks:/.test(o),
    (o) => { const m = o.match(/Sinks:([\s\S]*?)(?:\n\s*[│├└ ]*\n|Sources:)/); return firstLines(m ? m[1] : o, 8); }],
  ['Microphones', 'arecord', ['-l'], (o) => /card \d+/.test(o), (o) => firstLines(o.split('\n').filter(l => /^card/.test(l)).join('\n'))],
  ['Cameras', 'v4l2-ctl', ['--list-devices'], (o) => /\/dev\/video/.test(o), (o) => firstLines(o, 8)],
  ['Failed services', 'systemctl', ['--failed', '--no-legend', '--plain', '--no-pager'],
    (o) => !o.trim(), (o) => o.trim() ? firstLines(o) : 'none'],
];

// Every network interface with an IPv4 address, tagged wired / Wi-Fi by its
// Linux name (eno/enp/eth = cable, wl = Wi-Fi). The show box must be on the cable.
function interfaces() {
  const list = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const kind = /^(en|eth)/i.test(name) || /ethernet/i.test(name) ? 'wired'
        : /^wl/i.test(name) || /wi-?fi|wlan|wireless/i.test(name) ? 'wifi' : 'other';
      list.push({ name, ip: a.address, kind });
    }
  }
  return list;
}

async function reach(name, url, headers = {}) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(NET_TIMEOUT_MS) });
    // Any HTTP answer proves the route works; 401 just means "no key sent".
    return { name, ok: r.status < 500, detail: `HTTP ${r.status} in ${Date.now() - t0} ms` };
  } catch (e) {
    return { name, ok: false, detail: e.name === 'TimeoutError' ? `no answer in ${NET_TIMEOUT_MS / 1000} s` : e.message };
  }
}

// extra: [{ name, check: async () => ({ ok, detail }) }]
async function runPreshow({ isWindows = process.platform === 'win32', anthropicKey = null, elevenKey = null, extra = [] } = {}) {
  const t0 = Date.now();
  const jobs = [];

  for (const [name, bin, args, okFn, detailFn] of LINUX_CHECKS) {
    if (isWindows) { jobs.push(Promise.resolve({ name, ok: null, detail: 'Linux only' })); continue; }
    jobs.push(run(bin, args).then(r => ({
      name, ok: r.ok && okFn(r.out), detail: r.ok ? detailFn(r.out) : r.out,
    })));
  }

  jobs.push(reach('Claude API', 'https://api.anthropic.com/v1/models',
    anthropicKey ? { 'x-api-key': anthropicKey, 'anthropic-version': '2023-06-01' } : {}));
  jobs.push(reach('ElevenLabs API', 'https://api.elevenlabs.io/v1/models', elevenKey ? { 'xi-api-key': elevenKey } : {}));

  for (const x of extra) {
    jobs.push(Promise.race([
      Promise.resolve().then(x.check).then(r => ({ name: x.name, ...r })),
      new Promise(r => setTimeout(() => r({ name: x.name, ok: false, detail: `timed out after ${CMD_TIMEOUT_MS / 1000} s` }), CMD_TIMEOUT_MS)),
    ]).catch(e => ({ name: x.name, ok: false, detail: e.message })));
  }

  const checks = await Promise.all(jobs);
  const nets = interfaces();
  checks.unshift({
    name: 'Network',
    ok: isWindows ? null : nets.some(n => n.kind === 'wired'),
    detail: nets.length ? nets.map(n => `${n.name} ${n.ip} (${n.kind})`).join(' · ') : 'no IPv4 address',
  });

  const failed = checks.filter(c => c.ok === false).map(c => c.name);
  return { ok: failed.length === 0, failed, host: os.hostname(), ms: Date.now() - t0, at: new Date().toISOString(), checks };
}

module.exports = { runPreshow, interfaces };
