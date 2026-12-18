// Development-only bridge: lets the browser preview (npm run dev) use a real
// local PTY, real local files and real system metrics before the Tauri shell
// is built. The Tauri build replaces this with Rust commands (src-tauri).
//
// Security: WebSockets are not covered by CORS, so any page could try to open
// ws://localhost. Every connection must present the per-run token (injected
// into index.html served by this dev server only) and a same-origin Origin.

import { WebSocketServer } from 'ws';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn as spawnProc } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const TOKEN = randomBytes(24).toString('hex');
const MAX_FILE = 4 * 1024 * 1024;

export function crossTermBridge({ projectRoot }) {
  const root = fs.realpathSync(projectRoot);
  return {
    name: 'crossterm-dev-bridge',
    apply: 'serve',
    transformIndexHtml(html) {
      return html.replace('</head>', `<meta name="ct-bridge-token" content="${TOKEN}"></head>`);
    },
    configureServer(server) {
      const wss = new WebSocketServer({ noServer: true });
      server.httpServer?.on('upgrade', (req, socket, head) => {
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname !== '/__crossterm') return;
        const origin = req.headers.origin || '';
        const host = req.headers.host || '';
        const okOrigin = origin === `http://${host}` && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
        if (!okOrigin || url.searchParams.get('token') !== TOKEN) {
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => attach(ws, root));
      });
    },
  };
}

function inside(root, p) {
  const resolved = path.resolve(root, p);
  const real = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
  if (real !== root && !real.startsWith(root + path.sep)) throw new Error('path outside project root');
  return real;
}

function sshHosts() {
  const file = path.join(os.homedir(), '.ssh', 'config');
  if (!fs.existsSync(file)) return [];
  const hosts = [];
  let current = null;
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim();
    const m = /^(\w+)\s*=?\s*(.+)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    if (key === 'host') {
      current = null;
      for (const alias of m[2].split(/\s+/)) {
        if (/[*?!]/.test(alias)) continue;
        current = { alias, hostName: alias, user: '' };
        hosts.push(current);
      }
    } else if (current && key === 'hostname') current.hostName = m[2];
    else if (current && key === 'user') current.user = m[2];
  }
  return hosts;
}

function serialPorts() {
  try {
    return fs.readdirSync('/dev').filter((n) => /^tty(USB|ACM)\d+$/.test(n)).map((n) => '/dev/' + n);
  } catch {
    return [];
  }
}

let lastCpu = null;
function cpuSample() {
  const lines = fs.readFileSync('/proc/stat', 'utf8').split('\n').filter((l) => /^cpu\d* /.test(l));
  const now = lines.map((l) => {
    const v = l.trim().split(/\s+/).slice(1).map(Number);
    const idle = v[3] + (v[4] || 0);
    const total = v.reduce((a, b) => a + b, 0);
    return { idle, total };
  });
  const prev = lastCpu;
  lastCpu = now;
  if (!prev) return null;
  const pct = now.map((c, i) => {
    const dt = c.total - prev[i].total;
    return dt > 0 ? Math.max(0, Math.min(100, (1 - (c.idle - prev[i].idle) / dt) * 100)) : 0;
  });
  return { total: pct[0], cores: pct.slice(1) };
}

function memInfo() {
  const map = {};
  for (const l of fs.readFileSync('/proc/meminfo', 'utf8').split('\n')) {
    const m = /^(\w+):\s+(\d+)/.exec(l);
    if (m) map[m[1]] = Number(m[2]) * 1024;
  }
  return { total: map.MemTotal, available: map.MemAvailable, swapTotal: map.SwapTotal, swapFree: map.SwapFree };
}

function netInfo() {
  const addrs = os.networkInterfaces();
  return fs
    .readFileSync('/proc/net/dev', 'utf8')
    .split('\n')
    .slice(2)
    .filter(Boolean)
    .map((l) => {
      const [name, rest] = l.split(':');
      const v = rest.trim().split(/\s+/).map(Number);
      const iface = name.trim();
      let state = 'unknown';
      try {
        state = fs.readFileSync(`/sys/class/net/${iface}/operstate`, 'utf8').trim();
      } catch {}
      return {
        name: iface,
        rxBytes: v[0],
        txBytes: v[8],
        state,
        addrs: (addrs[iface] || []).filter((a) => a.family === 'IPv4').map((a) => `${a.address}/${a.netmask}`),
      };
    });
}

function temperature() {
  try {
    const zones = fs
      .readdirSync('/sys/class/thermal')
      .filter((z) => z.startsWith('thermal_zone'))
      .map((z) => ({ z, type: fs.readFileSync(`/sys/class/thermal/${z}/type`, 'utf8').trim().toLowerCase() }));
    for (const want of ['x86_pkg_temp', 'cpu', 'soc']) {
      const hit = zones.find((x) => x.type.includes(want));
      if (hit) return Number(fs.readFileSync(`/sys/class/thermal/${hit.z}/temp`, 'utf8')) / 1000;
    }
  } catch {}
  return null;
}

async function gitInfo(root) {
  try {
    const { stdout: branch } = await run('git', ['-C', root, 'rev-parse', '--abbrev-ref', 'HEAD']);
    const { stdout: status } = await run('git', ['-C', root, 'status', '--porcelain']);
    return { branch: branch.trim(), changed: status.split('\n').filter(Boolean).length };
  } catch {
    return null;
  }
}

async function version(cmd) {
  try {
    const { stdout } = await run(cmd, ['--version'], { timeout: 5000 });
    return stdout.trim().split('\n')[0];
  } catch {
    return null;
  }
}

function attach(ws, root) {
  let ptyMod = null;
  const sessions = new Map();
  const asks = new Map();
  const send = (obj) => ws.readyState === 1 && ws.send(JSON.stringify(obj));

  const methods = {
    async init() {
      return {
        hostname: os.hostname(),
        user: os.userInfo().username,
        platform: `${os.type()} ${os.release()}`,
        arch: os.arch(),
        projectRoot: root,
        projectName: path.basename(root),
      };
    },
    async connections() {
      return {
        ssh: sshHosts(),
        serial: serialPorts(),
        shell: process.env.SHELL || '/bin/bash',
      };
    },
    async readDir({ dir }) {
      const full = inside(root, dir || '.');
      return fs
        .readdirSync(full, { withFileTypes: true })
        .filter((e) => !['.git', 'node_modules', 'target', 'dist'].includes(e.name))
        .map((e) => ({ name: e.name, path: path.relative(root, path.join(full, e.name)), dir: e.isDirectory() }))
        .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
    },
    async readFile({ file }) {
      const full = inside(root, file);
      const st = fs.statSync(full);
      if (st.size > MAX_FILE) throw new Error('file too large for the editor preview');
      return { content: fs.readFileSync(full, 'utf8'), mtimeMs: st.mtimeMs };
    },
    async writeFile({ file, content, expectMtimeMs }) {
      const full = inside(root, file);
      const st = fs.statSync(full);
      if (expectMtimeMs && Math.abs(st.mtimeMs - expectMtimeMs) > 1) throw new Error('file changed on disk since it was opened');
      const tmp = `${full}.crossterm-tmp-${process.pid}`;
      fs.writeFileSync(tmp, content, { mode: st.mode });
      fs.renameSync(tmp, full);
      return { mtimeMs: fs.statSync(full).mtimeMs };
    },
    async sys() {
      const disk = fs.statfsSync('/');
      return {
        ts: Date.now(),
        hostname: os.hostname(),
        kernel: os.release(),
        arch: os.arch(),
        uptimeSec: os.uptime(),
        load: os.loadavg(),
        cpu: cpuSample(),
        cpuModel: os.cpus()[0]?.model ?? '',
        mem: memInfo(),
        disk: { total: disk.blocks * disk.bsize, avail: disk.bavail * disk.bsize },
        net: netInfo(),
        tempC: temperature(),
      };
    },
    async git() {
      return gitInfo(root);
    },
    async aiProviders() {
      const [codex, claude, copilot] = await Promise.all([version('codex'), version('claude'), version('copilot')]);
      return [
        { id: 'codex', name: 'ChatGPT Codex', detail: codex, available: !!codex },
        { id: 'claude', name: 'Claude Code', detail: claude, available: !!claude },
        { id: 'copilot', name: 'GitHub Copilot', detail: copilot, available: !!copilot },
        { id: 'openai', name: 'OpenAI API', detail: process.env.OPENAI_API_KEY ? 'key in environment' : null, available: false },
      ];
    },
    async spawn({ sid, kind, target, cols, rows }) {
      ptyMod ??= (await import('node-pty')).default;
      let file;
      let args = [];
      if (kind === 'local') file = process.env.SHELL || '/bin/bash';
      else if (kind === 'ssh') {
        const known = sshHosts().some((h) => h.alias === target);
        if (!known) throw new Error('unknown ssh host alias');
        file = 'ssh';
        args = ['--', target];
      } else throw new Error(`${kind} sessions are not available in the browser preview`);
      const p = ptyMod.spawn(file, args, {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: kind === 'local' ? root : os.homedir(),
        env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
      });
      sessions.set(sid, p);
      p.onData((data) => send({ event: 'pty.data', sid, data }));
      p.onExit(({ exitCode }) => {
        sessions.delete(sid);
        send({ event: 'pty.exit', sid, exitCode });
      });
      return { pid: p.pid };
    },
    async write({ sid, data }) {
      sessions.get(sid)?.write(data);
    },
    async resize({ sid, cols, rows }) {
      sessions.get(sid)?.resize(Math.max(2, cols), Math.max(2, rows));
    },
    // AI assistant: drives the user's own installed CLI in a read-only mode.
    // The prompt goes over stdin, never through a shell.
    async aiAsk({ rid, provider, prompt }) {
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 200000) throw new Error('empty or oversized prompt');
      let cmd;
      let args;
      if (provider === 'claude') {
        cmd = 'claude';
        args = ['-p', '--output-format', 'text', '--no-session-persistence', '--tools', 'Read,Grep,Glob'];
      } else if (provider === 'codex') {
        cmd = 'codex';
        args = ['exec', '--sandbox', 'read-only', '--ephemeral', '--skip-git-repo-check', '--color', 'never', '-C', root, '-'];
      } else throw new Error(`${provider} is not connected in this preview`);
      const child = spawnProc(cmd, args, { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
      asks.set(rid, child);
      const timer = setTimeout(() => child.kill('SIGTERM'), 300000);
      let err = '';
      child.stdout.on('data', (d) => send({ event: 'ai.data', sid: rid, data: d.toString() }));
      child.stderr.on('data', (d) => (err = (err + d.toString()).slice(-4000)));
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        asks.delete(rid);
        send({ event: 'ai.done', sid: rid, code, signal, error: code === 0 ? null : err.trim().split('\n').slice(-3).join('\n') });
      });
      child.on('error', (e) => send({ event: 'ai.done', sid: rid, code: -1, error: String(e.message) }));
      child.stdin.end(prompt);
      return { started: true };
    },
    async aiCancel({ rid }) {
      asks.get(rid)?.kill('SIGTERM');
    },
    async kill({ sid }) {
      sessions.get(sid)?.kill();
    },
  };

  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    const fn = methods[msg.method];
    if (!fn) return send({ id: msg.id, error: `unknown method ${msg.method}` });
    try {
      send({ id: msg.id, result: await fn(msg.params || {}) });
    } catch (e) {
      send({ id: msg.id, error: String(e?.message || e) });
    }
  });
  ws.on('close', () => {
    for (const p of sessions.values()) p.kill();
    sessions.clear();
    for (const c of asks.values()) c.kill('SIGTERM');
    asks.clear();
  });
}
