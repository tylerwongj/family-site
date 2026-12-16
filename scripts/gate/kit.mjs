// Gate kit library (shared-ai-context/gate-kit, copied into each project as scripts/gate/kit.mjs). Don't edit the
// copy: change the kit, then `node ~/Documents/shared-ai-context/gate-kit/install.mjs --update`.
// A gate (Lauren Tan's rung 3) = scripts/quick-check.mjs runs the REAL app headless + muted and prints PASS/FAIL per
// item; the Stop hook (scripts/hooks/stop-check.mjs) blocks a chat from finishing on FAIL; scripts/test-the-tester.mjs
// proves each check fails when a real past bug is put back.
import { spawn, spawnSync, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const GATE_KIT_VERSION = 15; // v15: handle test server port collisions and bound startup probes
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const LAST = path.join(ROOT, '.proof', 'gate-last.json');
export const PLANTED = path.join(ROOT, '.local', 'planted-break.json');
export const SHARED = path.join(os.homedir(), 'Documents', 'shared-ai-context');
export const readJson = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };

// One code for "the project exactly as it is on disk": every file git sees (committed or new, not ignored) minus
// notes that can't change behaviour (.md/.txt, docs/, .claude/, proof). Any source change = a new code, so an old
// PASS no longer counts. Files over 2 MB (art, builds) count by size + time, not content.
const NOT_SOURCE = (f) => /\.(md|txt)$/i.test(f) || /^(docs|\.claude|\.proof|\.local|node_modules)\//.test(f);
const sourceFiles = (root) => {
  try { return execSync('git ls-files -co --exclude-standard', { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 }).split('\n').filter((x) => x && !NOT_SOURCE(x)).sort(); } catch { return []; }
};
// The kit's own files in a project (install.mjs --update copies them in; each computer's sync commits them by itself).
export const KIT_OWN = ['scripts/gate/kit.mjs', 'scripts/hooks/stop-check.mjs', 'scripts/test-the-tester.mjs'];
const git = (args, root, timeout = 15000) => spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
const gitLines = (args, root) => git(args, root).stdout?.split('\n').map((l) => l.trim()).filter(Boolean) || [];

// Is this copy behind GitHub? Tyler works on two computers, and a copy that missed the other one's pushes is judged
// on old code (2026-11-25: Rooftop Tag, Bolt Squad and Trap Party Royale looked blocked by "older gaps" for hours on
// the Mac; GitHub already had the fixes, a fetch + rebase cleared them). Fetches origin (at most once per
// GATE_FETCH_EVERY_MS, default 2 min: a tester run starts the gate per break), then compares HEAD with origin's main
// branch. Returns { behind, main, files }: files = source on GitHub that differs here (the kit's own files, which
// both computers commit by themselves, and notes don't count), or { skip: why } when there is no remote or no network.
export function behindGitHub(root = ROOT) {
  if (git(['remote', 'get-url', 'origin'], root).status !== 0) return { skip: 'no GitHub remote' };
  let fetched = 0;
  try { fetched = fs.statSync(path.resolve(root, git(['rev-parse', '--git-path', 'FETCH_HEAD'], root).stdout.trim())).mtimeMs; } catch { /* never fetched */ }
  if (Date.now() - fetched >= Number(process.env.GATE_FETCH_EVERY_MS ?? 120000)) {
    const f = git(['fetch', '--quiet', '--no-tags', 'origin'], root, 30000);
    if (f.status !== 0) return { skip: `git fetch failed (offline?): ${String(f.error?.message || f.stderr || '').trim().split('\n').pop().slice(0, 160)}` };
  }
  const head = git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], root).stdout?.trim();
  const main = [head, 'origin/main', 'origin/master'].find((b) => b && git(['rev-parse', '--verify', '--quiet', `${b}^{commit}`], root).status === 0);
  if (!main) return { skip: 'GitHub has no main branch yet' };
  const behind = Number(git(['rev-list', '--count', `HEAD..${main}`], root).stdout?.trim() || 0);
  if (!behind) return { behind: 0, main, files: [] };
  // changed on GitHub since the copies split AND still different here (an edit both sides made doesn't count)
  const differ = new Set(gitLines(['diff', '--name-only', 'HEAD', main], root));
  const files = gitLines(['diff', '--name-only', `HEAD...${main}`], root).filter((f) => differ.has(f) && !KIT_OWN.includes(f) && !NOT_SOURCE(f));
  return { behind, main, files };
}

// The code the gate runs: scripts/quick-check.mjs, package.json's test script, test files, and every project file
// those name by a relative path (an import, a spawned script, `npm run x`), followed on. Never node_modules or
// builds, the kit's own files or scripts/gate-breaks.mjs (planted bugs on purpose).
const CODE_FILE = /\.([cm]?[jt]sx?|py|sh)$/i;
const BUILT = /(^|\/)(node_modules|dist|build|vendor|coverage|\.wrangler)\//;
export function gateCode(root = ROOT) {
  const all = new Set(sourceFiles(root).filter((f) => CODE_FILE.test(f) && !BUILT.test(f) && !KIT_OWN.includes(f) && f !== 'scripts/gate-breaks.mjs'));
  const scripts = readJson(path.join(root, 'package.json'), {})?.scripts || {};
  const seen = new Set(), queue = [], ran = new Set();
  const add = (f) => { if (all.has(f) && !seen.has(f)) { seen.add(f); queue.push(f); } };
  const follow = (text, from) => {
    for (const m of text.matchAll(/['"`\s]((?:\.{1,2}\/)*[\w@-][\w@./-]*\.(?:[cm]?[jt]sx?|py|sh))(?=['"`\s]|$)/g)) {
      add(path.posix.normalize(path.posix.join(from, m[1])));
      add(path.posix.normalize(m[1]));
    }
    for (const m of text.matchAll(/\bnpm(?:\.cmd)?\s+(?:run(?:-script)?\s+)?([\w:.-]+)/g)) {
      if (typeof scripts[m[1]] === 'string' && !ran.has(m[1])) { ran.add(m[1]); follow(` ${scripts[m[1]]} `, '.'); }
    }
  };
  add('scripts/quick-check.mjs');
  for (const f of all) if (/(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(f)) add(f);
  follow(' npm test ', '.');
  while (queue.length) {
    const f = queue.shift();
    let text = '';
    try { text = fs.readFileSync(path.join(root, f), 'utf8'); } catch { continue; }
    if (text.length < 2e6) follow(text, path.posix.dirname(f));
  }
  return [...seen].sort();
}

// A path that exists only on Tyler's PC makes the gate crash on the Mac, where most chats run (2026-11-25: Trap Race's
// play-check imported the shared UI audit by file:///C:/Users/tyler/..., and 8 more games did the same). Only a string
// that IS the path counts ('C:/Users/tyler/Documents/x', `file:///C:/...`): text that mentions one (a prompt telling
// the PC what to run) and comment lines don't. A line that must name the PC path ends with `pc-path-ok: <why>`.
const PC_PATH = /['"`](?:file:\/\/\/C:\/Users\/tyler\b|C:\/Users\/tyler\/Documents\b)/i;
export function pcOnlyPaths(root = ROOT) {
  const hits = [];
  for (const f of gateCode(root)) {
    let text = '';
    try { text = fs.readFileSync(path.join(root, f), 'utf8'); } catch { continue; }
    if (!PC_PATH.test(text)) continue;
    const hash = /\.(py|sh)$/i.test(f);
    text.split(/\r?\n/).forEach((line, i) => {
      const m = PC_PATH.exec(line);
      if (!m || /pc-path-ok/.test(line)) return;
      const t = line.trim();
      if (/^(\/\/|\/\*|\*)/.test(t) || (hash && t.startsWith('#'))) return;
      if (/(^|[\s;,(){}])\/\/(?!\/)/.test(line.slice(0, m.index))) return; // after a // comment (not file:/// or https://)
      hits.push(`${f}:${i + 1}  ${t.slice(0, 140)}`);
    });
  }
  return hits;
}

// The two checks every gate runs, as gate items ({ name, pass, why, sec }): runGate runs them first, and the Stop hook
// runs them itself for a gate with its own runner (install.mjs --adopt), which never calls runGate.
export const STALE = 'this copy has the newest code from GitHub', PCPATH = 'no PC-only paths in the code the gate runs';
export function staleCheck(root = ROOT) {
  const s = Date.now();
  const b = behindGitHub(root);
  const stale = !!b.files?.length;
  const more = stale && b.files.length > 6 ? ` and ${b.files.length - 6} more` : '';
  return { name: STALE, pass: !stale, sec: Math.round((Date.now() - s) / 100) / 10, ...(b.skip && b.skip !== 'no GitHub remote' ? { note: `not checked: ${b.skip}` } : {}),
    // merge, not rebase: both computers commit their own kit roll-outs, so a rebase replays a clash per commit
    why: stale ? `this copy is ${b.behind} commit(s) behind GitHub (${b.main}): pull/rebase first (commit your work, then git merge ${b.main}; when only the kit's own files clash: node ~/Documents/shared-ai-context/gate-kit/install.mjs --update . and git add them); the gate would judge old code. Newer on GitHub: ${b.files.slice(0, 6).join(', ')}${more}` : '' };
}
export function pcPathCheck(root = ROOT) {
  const s = Date.now();
  const hits = pcOnlyPaths(root);
  return { name: PCPATH, pass: !hits.length, sec: Math.round((Date.now() - s) / 100) / 10,
    why: hits.length ? `${hits.slice(0, 8).join('\n')}\nThese paths exist only on Tyler's PC, so this gate crashes on the Mac. Build them from the home folder (works in any copy): pathToFileURL(path.join(os.homedir(), 'Documents', 'shared-ai-context', 'tools', 'ui-audit.mjs')).href, or relative to this file: new URL('../../shared-ai-context/tools/ui-audit.mjs', import.meta.url).href. A line that must name the PC (a command sent to it) ends with // pc-path-ok: <why>.` : '' };
}

// Did THIS chat change the project? Its transcript (and its helpers' transcripts in <transcript>/subagents/) has an
// Edit / Write / MultiEdit / NotebookEdit inside root, or a shell command that writes (sed -i, >, git pull, Set-Content...)
// not run after a cd to another folder. A chat that only read here never answers for another chat's half-done work
// (2026-11-24: a read-only Mission Control chat was blocked twice by a red gate from another chat's unfinished edits,
// rewriting its reply each time). A false "yes" only runs the gate as before; no transcript (run by hand, by
// gate-required.js for another folder's chat, by the tester) = yes.
const SHELL_WRITE = /(?:^|[;&|(]\s*)(?:sed\s+-i|perl\s+-\w*i|mv|cp|rm|tee|touch|mkdir|git\s+(?:apply|checkout|switch|reset|restore|merge|pull|stash|rebase|cherry-pick|revert|am|clean)|npm(?:\.cmd)?\s+(?:i|install|uninstall)|Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item)\b|(?<![0-9&=>-])>>?\s*(?!&|\/dev\/null|\$null|nul\b)[^\s|;&>=]/i;
// Code in quotes (node -e "...", a heredoc'd script) is read for file writes only: "x > 0" there is no redirect.
const CODE_WRITE = /\b(?:writeFileSync|appendFileSync|renameSync|rmSync|unlinkSync|copyFileSync|writeFile|appendFile)\s*\(/;
const shellWrites = (cmd) => CODE_WRITE.test(cmd) || SHELL_WRITE.test(cmd.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""'));
// The folder a shell command moves to first: a cd at the start, or after folder names set first and joined by ; or &&
// (`H="<scratch clone>"; cd "$H"; sed -i ...`: game-hub 2026-11-25, a chat working in its own clone as the shared
// checkout's rules say was blocked three times by the shared copy being behind GitHub). null = no cd: it ran here.
export function shellDir(cmd) {
  const vars = {};
  let rest = String(cmd);
  for (let m; (m = /^\s*(?:export\s+)?([A-Za-z_]\w*)=(?:"([^"]*)"|'([^']*)'|([^\s;&]*))\s*(?:;|&&)/.exec(rest)); rest = rest.slice(m[0].length)) vars[m[1]] = m[2] ?? m[3] ?? m[4];
  const cd = /^\s*(?:cd|Set-Location|pushd)\s+(["']?)([^"';&\n]+)\1/i.exec(rest);
  if (!cd) return null;
  return cd[2].trim().replace(/\$\{?([A-Za-z_]\w*)\}?/g, (all, n) => (n in vars ? vars[n] : all));
}
// Symlinks resolved (the nearest folder that exists): Node loads this file by its real path, so on the Mac ROOT under
// /var/folders is /private/var/folders while a chat's edit says /var/folders (the self-test failed there until v9).
const realish = (p) => { for (let d = p, rest = ''; ; rest = path.join(path.basename(d), rest), d = path.dirname(d)) { try { return path.join(fs.realpathSync.native(d), rest); } catch { if (path.dirname(d) === d) return p; } } };
const normPath = (p) => realish(path.resolve(String(p).replace(/^~(?=[\\/])/, os.homedir()).replace(/^\/([a-z])\//i, '$1:/'))).replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
export function editedBy(transcript, root = ROOT) {
  if (!transcript || !fs.existsSync(transcript)) return true;
  const r = normPath(root);
  const inside = (p) => { const n = normPath(p); return n === r || n.startsWith(r + '/'); };
  const files = [transcript];
  const sub = path.join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  try { for (const f of fs.readdirSync(sub)) if (f.endsWith('.jsonl')) files.push(path.join(sub, f)); } catch { /* no helpers */ }
  for (const f of files) {
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line.includes('"tool_use"')) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      for (const p of (e.message && Array.isArray(e.message.content) ? e.message.content : [])) {
        if (p.type !== 'tool_use' || !p.input) continue;
        if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(p.name) && inside(p.input.file_path || p.input.notebook_path || '')) return true;
        if (/^(Bash|PowerShell)$/.test(p.name) && shellWrites(String(p.input.command || ''))) {
          const dir = shellDir(p.input.command);
          if (dir === null || inside(dir)) return true;
        }
      }
    }
  }
  return false;
}

// Sibling folders a project runs code from (package.json "gate": { "watch": ["../room-kit/src"] }): their files count in
// the fingerprint too, so a change there re-runs this project's gate and a break the tester plants there is seen
// (room-kit's table kit, 2026-11-30: six table games import their hand, clock and turn chip from it).
export const watchedDirs = (root = ROOT) => (readJson(path.join(root, 'package.json'), {})?.gate?.watch || []).filter((d) => typeof d === 'string' && d);
export function fingerprint(root = ROOT) {
  const h = createHash('sha1');
  const add = (base, f, label) => {
    let st;
    try { st = fs.statSync(path.join(base, f)); } catch { return; } // deleted, not yet committed
    if (!st.isFile()) return;
    h.update(label + '\0');
    h.update(st.size > 2e6 ? `${st.size}:${st.mtimeMs}` : fs.readFileSync(path.join(base, f)));
    h.update('\0');
  };
  for (const f of sourceFiles(root)) add(root, f, f);
  for (const d of watchedDirs(root)) {
    const base = path.resolve(root, d);
    if (fs.existsSync(base)) for (const f of sourceFiles(base)) add(base, f, `${d}/${f}`);
  }
  return h.digest('hex').slice(0, 12);
}

const tail = (text) => {
  const lines = String(text || '').trim().split(/\r?\n/);
  const hits = lines.filter((l) => /FAIL|✗|✖|×|\berror\b|Error|expected|assert/i.test(l)).slice(0, 8);
  return (hits.length ? hits : lines.slice(-8)).join('\n').slice(0, 1200);
};

// Run the gate's items in order and print PASS/FAIL per item. An item = { name, run } where run is a shell command
// (passes on exit 0; or { name, cmd: () => 'command' } when it needs a url an earlier item made) or a function returning true/undefined (pass), a string (fail: why), an array of problems
// (pass when empty) or { pass, why }. Writes .proof/gate-last.json (read by the Stop hook, gates.mjs and Mission
// Control's Checks tab). Returns the exit code: `process.exitCode = await runGate([...])`.
// GATE_ONLY=<regex> (how test-the-tester runs a break's own check alone) runs only the items whose name matches, plus
// the items marked `setup: true` (starting the app); it is never a gate pass: it writes .proof/gate-partial.json, not
// the stamp the Stop hook trusts.
export async function runGate(items, { name = path.basename(ROOT), after } = {}) {
  const t0 = Date.now();
  const fp = fingerprint();
  const onlyArg = process.env.GATE_ONLY || '';
  const only = onlyArg ? new RegExp(onlyArg, 'i') : null;
  const picked = (n) => !only || only.test(n);
  const list = items.filter(Boolean).filter((it) => it.setup || picked(it.name));
  const CTRL = 'no invisible control characters in code', LINT = "Tyler's lint rules (shared ESLint)";
  const results = [];
  const say = (r) => console.log(`${r.pass ? 'PASS' : 'FAIL'} ${r.name}${r.pass ? '' : `\n    ${String(r.why || 'failed').replace(/\n/g, '\n    ')}`}`);
  if (fs.existsSync(PLANTED) && !process.env.PLANTED_BY_TESTER) {
    const left = readJson(PLANTED, {});
    const r = { name: 'no planted break left behind', pass: false, why: `${left.file} still has a break the tester planted: run node scripts/test-the-tester.mjs (it puts the file back first)` };
    results.push(r); say(r);
  }
  if (only && !list.some((it) => !it.setup) && ![CTRL, LINT, STALE, PCPATH].some(picked)) {
    const r = { name: 'GATE_ONLY names a check', pass: false, why: `no item of scripts/quick-check.mjs matches /${onlyArg}/` };
    results.push(r); say(r);
  }
  // Every gate, first: judging a copy that is behind GitHub judges old code, so the other checks don't run.
  let stale = false;
  if (picked(STALE)) {
    const r = staleCheck();
    stale = !r.pass;
    results.push(r);
    if (stale) { say(r); console.log(`SKIP the other checks: they would judge old code`); } else if (r.note) console.log(`NOTE ${STALE}: ${r.note}`);
  }
  // Every gate, free: the code the gate runs must run on both computers.
  if (picked(PCPATH) && !stale) {
    const r = pcPathCheck();
    results.push(r); if (!r.pass) say(r);
  }
  // Every gate, free: a backslash sent through a shell (node -e, a heredoc) becomes an invisible control character
  // in code (\b turned into a backspace on 2026-10-16 and again 2026-10-22). Write code with Edit/Write instead.
  if (picked(CTRL) && !stale) {
    const stray = sourceFiles(ROOT).filter((f) => /\.(m?[jt]sx?|cjs|css|html?|json|py|cs|gd|svelte|vue)$/i.test(f)).filter((f) => {
      try { const b = fs.readFileSync(path.join(ROOT, f)); return b.length < 2e6 && b.some((c) => c < 32 && c !== 9 && c !== 10 && c !== 13); } catch { return false; }
    });
    const r = { name: CTRL, pass: !stray.length, why: `${stray.slice(0, 5).join(', ')}: a backslash went through a shell (\\b became a backspace). Rewrite those lines with the Edit tool.` };
    results.push(r); if (!r.pass) say(r);
  }
  // Every gate, free (~1-5 s): Tyler's shared ESLint rules (shared-ai-context/lint), each one a real past mistake with a
  // message written to the AI. Old problems sit in the project's eslint-suppressions.json; only new ones fail.
  if (picked(LINT) && !stale) {
    const s = Date.now();
    let r;
    try {
      const { lint } = await import(pathToFileURL(path.join(SHARED, 'lint', 'run.mjs')).href);
      const l = await lint(ROOT);
      r = { name: LINT, pass: l.pass, why: l.problems.slice(0, 8).map((p) => `${p.file}:${p.line}  ${p.message}`).join('\n') };
    } catch (e) { r = { name: LINT, pass: false, why: `the shared lint didn't run: ${String(e?.message || e).slice(0, 300)} (needs ~/Documents/shared-ai-context/lint; node shared-ai-context/lint/self-test.mjs)` }; }
    r.sec = Math.round((Date.now() - s) / 100) / 10;
    results.push(r); if (!r.pass) say(r);
  }
  try {
    for (const it of stale ? [] : list) {
      const s = Date.now();
      let pass = false, why = '';
      try {
        const cmd = typeof it.run === 'string' ? it.run : typeof it.cmd === 'function' ? it.cmd() : it.cmd;
        if (cmd) {
          const r = spawnSync(cmd, { cwd: ROOT, shell: true, encoding: 'utf8', maxBuffer: 1 << 27, timeout: (it.timeoutSec || 900) * 1000 });
          pass = r.status === 0;
          if (!pass) why = r.error ? `${r.error.message}` : tail(`${r.stdout}\n${r.stderr}`);
        } else {
          const v = await it.run();
          if (v === true || v === undefined) pass = true;
          else if (Array.isArray(v)) { pass = v.length === 0; why = v.slice(0, 8).join('\n'); }
          else if (typeof v === 'string') why = v;
          else if (v && typeof v === 'object') { pass = !!v.pass; why = v.why || ''; }
        }
      } catch (e) { why = String(e?.stack || e).split('\n').slice(0, 3).join('\n'); }
      const r = { name: it.name, pass, why, sec: Math.round((Date.now() - s) / 100) / 10 };
      results.push(r); say(r);
    }
  } finally { try { await after?.(); } catch { /* cleanup is best effort */ } }
  const failed = results.filter((r) => !r.pass);
  const took = Math.round((Date.now() - t0) / 1000);
  console.log(`\n${failed.length ? `FAIL  ${failed.length} of ${results.length} failed` : `PASS  all ${results.length} passed`} (${took} s, ${name} version ${fp}${only ? `; only /${onlyArg}/: not a gate pass` : ''})`);
  const stamp = {
    result: failed.length ? 'FAIL' : 'PASS', at: new Date().toISOString(), took, fp, name, kit: GATE_KIT_VERSION,
    by: process.env.GATE_BY || 'manual', items: results.map((r) => ({ name: r.name, pass: r.pass, why: String(r.why || '').slice(0, 400), sec: r.sec })),
  };
  fs.mkdirSync(path.dirname(LAST), { recursive: true });
  if (only) fs.writeFileSync(path.join(path.dirname(LAST), 'gate-partial.json'), JSON.stringify({ ...stamp, only: onlyArg, result: failed.length ? 'FAIL' : 'PARTIAL' }, null, 1));
  else fs.writeFileSync(LAST, JSON.stringify(stamp, null, 1));
  return failed.length ? 1 : 0;
}

// An item that FAILS until someone writes the real check (a fresh gate never passes empty).
export const todo = (what) => ({ name: what, run: () => `not written yet: replace this todo in scripts/quick-check.mjs with a real check (from this project's real past bugs)` });

const pkg = () => readJson(path.join(ROOT, 'package.json'), {});
// `npm test` when package.json has a real one; null otherwise (runGate skips nulls).
export function npmTest() {
  const t = pkg().scripts?.test;
  return t && !/no test specified/.test(t) ? { name: 'tests (npm test)', run: 'npm test --silent' } : null;
}
export const typecheck = () => (fs.existsSync(path.join(ROOT, 'tsconfig.json')) ? { name: 'typecheck', run: 'npx tsc --noEmit' } : null);

export function freePort() {
  return new Promise((ok, no) => { const s = net.createServer(); s.unref(); s.on('error', no); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
}

// Start the app on a spare port (never the live copy's port): `{port}` in cmd and env values is replaced, and PORT is
// set too. Ready = the url answers below 500. Returns { url, port, stop }. Only this process tree is stopped.
// HTTP alone can report a neighbor as ready before our app even binds.
// Check the detached shell's process group on Mac. Windows shells can
// spawn several descendants, so follow only the listener's parent chain.
function ownsListener(child, port, end) {
  const run = (cmd, args) => spawnSync(cmd, args, {
    encoding: 'utf8', windowsHide: true, timeout: Math.max(1, Math.min(3500, end - Date.now()))
  });
  if (process.platform === 'darwin') {
    const check = run('/usr/sbin/lsof', ['-nP', '-a', '-g' + child.pid, '-iTCP:' + port, '-sTCP:LISTEN', '-Fp']);
    return check.status === 0 && /^p\d+/m.test(check.stdout);
  }
  if (process.platform === 'win32') {
    const sockets = run('netstat.exe', ['-ano', '-p', 'tcp']);
    if (sockets.status !== 0) return false;
    for (const row of sockets.stdout.split(/\r?\n/)) {
      const [, local, remote, , pid] = row.trim().split(/\s+/);
      if (!['127.0.0.1:' + port, '0.0.0.0:' + port, '[::]:' + port].includes(local) ||
          !remote?.endsWith(':0') || !/^\d+$/.test(pid)) continue;
      if (Number(pid) === child.pid) return true;
      const script = `$n=${pid}; for($i=0; $n -gt 0 -and $i -lt 16; $i++){
        $n=(Get-CimInstance Win32_Process -Filter "ProcessId=$n" -Property ParentProcessId).ParentProcessId
        if($n -eq ${child.pid}){exit 0}
      }; exit 1`;
      if (run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]).status === 0) return true;
    }
    return false;
  }
  return true; // Other platforms retain the startup and exit checks.
}

// A free port is only a candidate until the app binds it. Check for a
// listener before launch, then retry only a failed bind on an automatic port.
async function checkAvailable(port) {
  await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(port, '127.0.0.1', () => probe.close(resolve));
  });
}

export async function startServer({ cmd, port, env = {}, path: p = '/', timeoutMs = 60000, cwd = ROOT }) {
  const end = Date.now() + timeoutMs;
  for (let attempt = 1; ; attempt++) {
    const candidate = port || await freePort();
    try {
      await checkAvailable(candidate);
      return await launch(candidate);
    } catch (err) {
      if (port || err.code !== 'EADDRINUSE' || attempt >= 3 || Date.now() >= end) throw err;
    }
  }

  async function launch(port) {
    const line = cmd.replace(/\{port\}/g, String(port));
    const own = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, String(v).replace(/\{port\}/g, String(port))]));
    const url = `http://127.0.0.1:${port}${p}`;
    const child = spawn(line, { cwd, shell: true, env: { ...process.env, PORT: String(port), BROWSER: 'none', ...own }, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    let log = '', finished = false, stopped = false, failure;
    const capture = d => { log = (log + d).slice(-4000); };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    // close follows the final stderr chunk, unlike exit.
    child.once('error', err => { failure = err; });
    child.once('close', () => { finished = true; });
    const stop = async () => {
      if (stopped || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
      stopped = true;
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      else { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } }
    };
    const pause = ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, Math.max(0, end - Date.now()))));
    const started = Date.now();
    while (Date.now() < end && !finished && !failure) {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(Math.max(1, end - Date.now())) });
        r.body?.cancel().catch(() => {});
        if (r.status < 500 && ownsListener(child, port, end)) {
          // A competing server can answer immediately while the child is
          // reporting its bind error. Give that early exit time to arrive.
          await pause(Math.max(0, 300 - (Date.now() - started)));
          if (!finished && !failure && child.exitCode === null && child.signalCode === null && Date.now() < end)
            return { url, port, stop, log: () => log };
        }
      } catch { /* not up yet */ }
      if (!finished && !failure) await pause(300);
    }
    await stop();
    if (failure) throw failure;
    if (finished) {
      const err = new Error(`the app stopped while starting (${line}):\n${log.slice(-800)}`);
      const bindFailure = log.split(/\r?\n/).some(line =>
        /\bEADDRINUSE\b|address already in use|port \d+ is already in use/i.test(line) &&
        line.split(/\D+/).includes(String(port)));
      if (bindFailure) err.code = 'EADDRINUSE';
      throw err;
    }
    throw new Error(`nothing answered on ${url} within ${Math.round(timeoutMs / 1000)} s (${line}). Does the app read PORT or {port}?\n${log.slice(-600)}`);
  }
}

// A tiny static file server for plain HTML games/sites (no build step). Returns { url, port, stop }.
export async function serveStatic(dir = ROOT, { port } = {}) {
  const http = await import('node:http');
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.woff2': 'font/woff2', '.glb': 'model/gltf-binary', '.wasm': 'application/wasm' };
  const srv = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    const f = path.join(dir, p);
    if (!f.startsWith(path.resolve(dir)) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': types[path.extname(f).toLowerCase()] || 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
  });
  await new Promise((ok, no) => {
    srv.once('error', no);
    srv.listen(port || 0, '127.0.0.1', () => { srv.off('error', no); ok(); });
  });
  port = srv.address().port;
  return { url: `http://127.0.0.1:${port}/`, port, stop: () => new Promise((ok) => srv.close(ok)) };
}

// Headless, muted Chromium from the project's own playwright(-core), else game-hub's. CHROME (the Mac sets it) wins.
export async function browser() {
  let chromium;
  for (const base of [ROOT, path.join(os.homedir(), 'Documents', 'game-hub')]) {
    const req = createRequire(path.join(base, 'noop.js'));
    for (const name of ['playwright-core', 'playwright']) {
      try { const m = await import(pathToFileURL(req.resolve(name)).href); chromium = m.chromium || m.default?.chromium; } catch { /* next */ }
      if (chromium) break;
    }
    if (chromium) break;
  }
  if (!chromium) throw new Error('no playwright-core in this project or game-hub: npm i -D playwright-core');
  const args = ['--mute-audio', '--autoplay-policy=user-gesture-required'];
  if (process.env.CHROME) return chromium.launch({ headless: true, executablePath: process.env.CHROME, args });
  try { return await chromium.launch({ headless: true, args }); } catch { return chromium.launch({ headless: true, channel: 'chrome', args }); }
}

// The shared UI audit (UI-MISTAKES.md: sideways scroll, spills, squashed text, console errors...). Returns problems.
export async function uiAudit(url, opts = {}) {
  const f = path.join(SHARED, 'tools', 'ui-audit.mjs');
  if (!fs.existsSync(f)) return [`the shared UI audit is missing on this computer (${f})`];
  const { runAudit } = await import(pathToFileURL(f).href);
  const b = opts.browser || await browser();
  try { return await runAudit(url, { widths: [1440, 780, 375], ...opts, browser: b }); } finally { if (!opts.browser) await b.close(); }
}

// Open a page, wait for `wait` (a selector), let it run `settleMs`, and report page/console errors. Returns problems.
export async function pageCheck(url, { wait = 'body', settleMs = 3000, viewport = { width: 1280, height: 800 }, browser: b0 } = {}) {
  const b = b0 || await browser();
  const problems = [];
  try {
    // the hub's friends socket (every Good Twist page opens one) is answered here, never the live server (Knockout Putt 2026-11-06)
    const ctx = await b.newContext({ viewport });
    await ctx.routeWebSocket(/friends\/ws/, () => {});
    const page = await ctx.newPage();
    page.on('pageerror', (e) => problems.push(`page error: ${e.message.slice(0, 200)}`));
    page.on('console', (m) => { if (m.type() === 'error') problems.push(`console error: ${m.text().slice(0, 200)}`); });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector(wait, { state: 'attached', timeout: 15000 }).catch(() => problems.push(`never showed ${wait}`));
    await page.waitForTimeout(settleMs);
    await ctx.close();
  } finally { if (!b0) await b.close(); }
  return [...new Set(problems)];
}

// The game hub's every-game checks for one local game (pop-ups, no auto-pause, phone fit, shared bar...).
// `url` may be a function, for a server an earlier item started.
export function everyGame(url, slug) {
  const tool = path.join(os.homedir(), 'Documents', 'game-hub', 'tools', 'every-game-checks.mjs');
  return {
    name: 'every-game checks (game hub)',
    run: () => {
      if (!fs.existsSync(tool)) return `game-hub is missing on this computer (${tool})`;
      // 15 min: the full set takes ~6 min alone on Tyler's 6-core PC (Patch Rush 2026-11-07: 5:54), more while other chats run
      const LIMIT = 900000;
      // --dir: this project's folder, so the hub's code checks read its files as they are (unpushed work, a scratch clone)
      const r = spawnSync(process.execPath, [tool, '--url', typeof url === 'function' ? url() : url, '--as', slug, '--dir', ROOT], { cwd: path.dirname(path.dirname(tool)), encoding: 'utf8', maxBuffer: 1 << 27, timeout: LIMIT });
      if (r.error?.code === 'ETIMEDOUT') return `the every-game checks were still running after ${LIMIT / 60000} min and were stopped (a busy PC?): re-run; the game was not judged`;
      // keep the reason lines ("  - controls: steer left ... changed nothing"): the summary row alone can't be fixed from
      const why = `${r.stdout}`.split(/\r?\n/).filter((l) => /^\s+- /.test(l)).join('\n');
      return r.status === 0 || [tail(`${r.stdout}\n${r.stderr}`), why].filter(Boolean).join('\n').slice(0, 2400);
    },
  };
}
