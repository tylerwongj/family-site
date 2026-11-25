// Test the tester (gate kit; Lauren Tan: a check counts only once it is proven to fail on the real mistake).
// 1) the quick check must PASS on the code as it is; 2) each break in scripts/gate-breaks.mjs (a real past bug put back
// on purpose) is planted one at a time: the gate must FAIL (naming `expect` when given) and the Stop hook must block;
// 3) every file and every gate stamp goes back exactly as it was. Run it in the background, never under a time limit:
// the untouched file waits in .local/planted-break.json and the next run (or this one) puts it back.
//   node scripts/test-the-tester.mjs                 exit 0 = every break caught, every file restored
//   node scripts/test-the-tester.mjs --only <regex>  only the breaks whose name, check or spec matches; when they name
//                                                    their checks, only those checks run (minutes, not the whole gate)
// A break = { name, what, file, from, to, expect } and, optionally:
//   check  the gate item that must catch it, by its name: that item runs alone (GATE_ONLY=^name$, honoured by runGate
//          and by a project's own runner) and must FAIL itself, naming `expect`. Without it the whole gate runs.
//   hook   false when the Stop hook's gate doesn't run that check (a project with a lighter Stop-hook gate); a string
//          when the check has another name there. Default: the hook must block, naming `check` when there is one.
//   open   why it is a known gap: a miss is listed as OPEN, not counted as a failure.
//   spec   where the break lives (shown in messages, matched by --only).
// Don't edit this copy: change shared-ai-context/gate-kit, then install.mjs --update. The breaks live in gate-breaks.mjs.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, LAST, PLANTED, fingerprint, readJson } from './gate/kit.mjs';

const PROOF = path.dirname(LAST);
const OUT = path.join(PROOF, 'tester-last.json');
const args = process.argv.slice(2);
const onlyArg = args.includes('--only') ? args[args.indexOf('--only') + 1] || '' : null;
const only = onlyArg === null ? null : new RegExp(onlyArg, 'i');

if (fs.existsSync(PLANTED)) {
  const left = readJson(PLANTED);
  fs.writeFileSync(path.join(ROOT, left.file), left.original);
  fs.rmSync(PLANTED, { force: true });
  console.log(`RESTORED ${left.file}: an earlier run was stopped while a break was planted`);
}

const all = (await import(pathToFileURL(path.join(ROOT, 'scripts', 'gate-breaks.mjs')).href)).default || [];
const breaks = all.filter((b) => !only || [b.name, b.check, b.spec].some((s) => s && only.test(s)));
const env = { ...process.env, PLANTED_BY_TESTER: '1', GATE_BY: 'tester' };
delete env.GATE_ONLY;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const node = (file, e, input) => spawnSync(process.execPath, [path.join(ROOT, file)], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 27, env: e, input });
/** the gate, whole or only some of its checks (by name) */
const gate = (checks) => node('scripts/quick-check.mjs', checks ? { ...env, GATE_ONLY: `^(${checks.map(esc).join('|')})$` } : env);
/** the real Stop hook, started as a finishing chat starts it (it picks its own gate: GATE_BY=stop-hook) */
const hook = () => {
  const e = { ...env };
  delete e.GATE_BY;
  const out = node('scripts/hooks/stop-check.mjs', e, '{}').stdout.trim().split(/\r?\n/).pop() || '';
  try { return JSON.parse(out); } catch { return {}; }
};
/** one check's FAIL block in a gate's output: its `FAIL <name>` line + the indented reason lines under it */
const failBlock = (out, name) => {
  const lines = out.split(/\r?\n/), i = lines.indexOf(`FAIL ${name}`);
  if (i < 0) return '';
  let j = i + 1;
  while (j < lines.length && /^ {4}/.test(lines[j])) j++;
  return lines.slice(i, j).join('\n');
};
const failLines = (out) => out.split(/\r?\n/).filter((l) => /^FAIL| {4}/.test(l)).slice(0, 12);
// the gate's stamps (.proof/gate-*.json: the last result, the one-block-per-version note, partial runs) as they were
const stampFiles = () => (fs.existsSync(PROOF) ? fs.readdirSync(PROOF).filter((f) => /^gate-.*\.json$/.test(f)) : []);
const snapStamps = () => Object.fromEntries(stampFiles().map((f) => [f, fs.readFileSync(path.join(PROOF, f), 'utf8')]));
const putBackStamps = (s) => {
  for (const f of stampFiles()) if (!(f in s)) fs.rmSync(path.join(PROOF, f), { force: true });
  for (const [f, text] of Object.entries(s)) fs.writeFileSync(path.join(PROOF, f), text);
};

const fp0 = fingerprint();
const t0 = Date.now();
const report = { at: new Date().toISOString(), fp: fp0, breaks: [], result: 'FAIL' };
let missed = 0;
const gaps = [];
let stamps = snapStamps();

if (!only && breaks.length < 2) { console.log(`FAIL only ${breaks.length} planted break(s) in scripts/gate-breaks.mjs: add at least 2, from real past bugs`); missed++; }
if (only && !breaks.length) { console.log(`FAIL no break's name, check or spec matches --only ${onlyArg}`); process.exit(1); }

// 1) the untouched code passes: the whole gate, or with --only the checks of the picked breaks
const baseChecks = only && breaks.every((b) => b.check) ? [...new Set(breaks.map((b) => b.check))] : null;
const base = gate(baseChecks);
const basePass = base.status === 0;
console.log(`${basePass ? 'PASS' : 'FAIL'} ${baseChecks ? `the ${baseChecks.length} check(s) of the picked break(s) pass` : 'the quick check passes'} on the untouched code${basePass ? '' : `\n    ${failLines(`${base.stdout}${base.stderr}`).join('\n    ')}`}`);
if (!basePass) missed++;
// a whole gate that passed stamped the untouched code: keep that PASS so the Stop hook doesn't run it again for nothing
if (basePass && !baseChecks) stamps = snapStamps();

// 2) each break: planted, its check (or the whole gate) must FAIL on it, and the Stop hook must block
for (const b of basePass ? breaks : []) {
  const file = path.join(ROOT, b.file);
  const where = b.spec || 'scripts/gate-breaks.mjs';
  const original = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  let { from, to } = b;
  // a break written with \n still plants in a CRLF file
  if (original?.includes('\r\n') && !original.includes(from)) { from = from.replace(/\n/g, '\r\n'); to = to.replace(/\n/g, '\r\n'); }
  if (original === null || !original.includes(from)) { console.log(`FAIL ${b.name}: the line to break is gone from ${b.file}; update the break in ${where}`); missed++; report.breaks.push({ name: b.name, ...(b.spec ? { spec: b.spec } : {}), caught: false, why: 'line moved' }); continue; }
  const hookName = typeof b.hook === 'string' ? b.hook : b.check;
  let caught = false, blocked = null, said = null, block = '', ran = true;
  const s = Date.now();
  try {
    fs.mkdirSync(path.dirname(PLANTED), { recursive: true });
    fs.writeFileSync(PLANTED, JSON.stringify({ file: b.file, original, pid: process.pid })); // pid: the Stop hook leaves a live run alone
    fs.writeFileSync(file, original.replace(from, to));
    const r = gate(b.check ? [b.check] : null);
    block = b.check ? failBlock(r.stdout, b.check) : r.status !== 0 ? `${r.stdout}${r.stderr}` : '';
    // a check that never ran (an earlier step it needs failed) caught nothing
    ran = !/\n {4}not run: /.test(block);
    caught = r.status !== 0 && !!block && ran && (!b.expect || new RegExp(b.expect, 'i').test(block));
    if (b.hook !== false) {
      said = hook();
      // blocked BY THIS CHECK: some other failing item (a typecheck error of the day) must not count
      blocked = said.decision === 'block' && (!hookName || String(said.reason || '').includes(`FAIL ${hookName}`));
    }
  } finally {
    fs.writeFileSync(file, original);
    fs.rmSync(PLANTED, { force: true });
  }
  const ok = caught && blocked !== false;
  const open = !ok && !!b.open;
  if (open) gaps.push(b.name);
  if (!ok && !open) missed++;
  report.breaks.push({ name: b.name, what: b.what || '', ...(b.spec ? { spec: b.spec } : {}), ...(b.check ? { check: b.check } : {}), caught, blocked, ...(b.open ? { open: b.open } : {}), sec: Math.round((Date.now() - s) / 1000) });
  if (ok && b.open) console.log(`NOTE ${b.name} is marked open in ${where} but its check catches it now: remove \`open\``);
  if (open) console.log(`OPEN ${b.name}: known gap, ${b.open}`);
  const who = b.spec || (b.check ? 'its check' : 'quick check');
  const verdict = caught ? 'FAILED (caught it)' : !block ? 'PASSED (missed it!)' : !ran ? 'did not run' : `failed, but not naming /${b.expect}/`;
  const hookSaid = blocked === null ? ', full gate only' : `, Stop hook ${blocked ? 'blocked' : said?.decision === 'block' ? `blocked, but not naming "${hookName}"` : 'let the chat finish'}`;
  console.log(`${ok ? 'PASS' : open ? 'OPEN' : 'FAIL'} ${b.name}${b.what ? ` (${b.what})` : ''}: ${who} ${verdict}${hookSaid}`);
  for (const l of (b.check ? block.split('\n').slice(1, 4) : failLines(block).slice(0, 4))) console.log(`    ${l.trim().slice(0, 300)}`);
}

// 3) everything back as it was: the files, and the stamps of the untouched code
putBackStamps(stamps);
if (fingerprint() !== fp0) { console.log('FAIL files differ from before the run!'); missed++; }

report.result = missed ? 'FAIL' : 'PASS';
const took = Math.round((Date.now() - t0) / 1000);
// a run of some breaks is not the proof of the whole list: only a full run writes the report gates.mjs reads
if (!only) { fs.mkdirSync(PROOF, { recursive: true }); fs.writeFileSync(OUT, JSON.stringify({ ...report, took }, null, 1)); }
const hooked = report.breaks.filter((b) => b.blocked).length, fullOnly = report.breaks.filter((b) => b.blocked === null && b.caught).length;
console.log(`\n${missed ? `FAIL  the tester found ${missed} problem(s)`
  : gaps.length ? `PASS  ${breaks.length - gaps.length} of ${breaks.length} planted breaks were caught and every file restored; NOT caught, known gap(s): ${gaps.join(', ')}`
    : `PASS  every planted break (${breaks.length}${only ? `, picked by --only ${onlyArg}` : ''}) was caught and every file restored`} (${took} s; ${hooked} also blocked the Stop hook${fullOnly ? `, ${fullOnly} caught by a check the Stop hook doesn't run` : ''})`);
process.exit(missed ? 1 : 0);
