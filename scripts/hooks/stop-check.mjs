// Claude Code Stop hook (gate kit; wired in .claude/settings.json as node "$CLAUDE_PROJECT_DIR/scripts/hooks/stop-check.mjs"
// with "asyncRewake": true, so it runs on the PC and the Mac). When a chat finishes and a source file changed since the
// last PASS, run scripts/quick-check.mjs IN THE BACKGROUND: the chat is free at once (a held Stop hook queued Tyler's
// own typed words, board notes and job notices: game-hub chats held 13-22 min, 2026-12-01). FAIL = exit 2 with what
// broke, which wakes the chat to fix it; PASS = exit 0, silent. Nothing changed = instant.
// Two chats in one folder: the second waits for the first run and uses its result (no port clash).
// A result for a version the code already moved past is dropped: the stop after that change judges the new version.
// Run any other way (gate-before-reply at wrap_up, test-the-tester, by hand) it answers like a blocking hook: JSON on stdout.
// --run-only: run the gate if needed and stamp it, report nothing (gate-before-reply starts it so it can stop waiting).
// One block per version: finishing again with no source change lets the chat stop, but it must tell Tyler.
// A chat that never changed this folder (only read it) isn't gated: a red gate from another chat's work is that chat's.
// Don't edit this copy: change shared-ai-context/gate-kit, then install.mjs --update.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, LAST, PLANTED, fingerprint, readJson, editedBy, staleCheck, pcPathCheck } from '../gate/kit.mjs';

let input = {};
try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { /* run by hand: no hook input */ }
const RUN_ONLY = process.argv.includes('--run-only');
const rewake = input.hook_event_name === 'Stop'; // started by Claude Code at a chat's stop (asyncRewake: in the background)
if (!editedBy(input.transcript_path)) process.exit(0);
const name = path.basename(ROOT);
const LOCK = path.join(ROOT, '.proof', 'gate-run.lock');
const FAILS = path.join(ROOT, '.proof', 'gate-fails.json');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// A tester run is planting known bugs right now (its pid is alive): every version it plants is broken on purpose, so
// gating now only re-blocks the chat once per plant (park-day 2026-11-20: 7 blocks in 9 minutes). Its own run reports;
// the chat's next stop after it finishes is gated as usual. The tester's own hook calls (PLANTED_BY_TESTER) still run.
const planted = readJson(PLANTED);
if (planted?.pid && !process.env.PLANTED_BY_TESTER && alive(planted.pid)) {
  console.log(JSON.stringify({ systemMessage: `${name}: a tester run (pid ${planted.pid}) is planting known bugs to prove the gate, so the gate waits; it runs at this chat's next stop after that run ends.` }));
  process.exit(0);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(path.join(ROOT, '.proof'), { recursive: true });

let fp = fingerprint();
let last = readJson(LAST);
if (!(last?.fp === fp)) {
  // another chat is running this gate: wait for it (up to 25 min: the test line may queue its browsers), then re-read
  const waitUntil = Date.now() + Number(process.env.GATE_LOCK_WAIT_MS || 25 * 60000);
  for (let l = readJson(LOCK); l && alive(l.pid) && l.pid !== process.pid && Date.now() < waitUntil; l = readJson(LOCK)) await sleep(2000);
  fp = fingerprint();
  last = readJson(LAST);
  if (!(last?.fp === fp)) {
    fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, fp, at: new Date().toISOString() }));
    let r, pre = [];
    // the whole gate, always: a GATE_ONLY left in the environment would run some checks and record their exit code as a PASS
    const env = { ...process.env, GATE_BY: process.env.GATE_BY || 'stop-hook' };
    delete env.GATE_ONLY;
    const quick = path.join(ROOT, 'scripts', 'quick-check.mjs');
    try {
      // a gate with its own runner (install.mjs --adopt) never calls runGate, so the checks every gate needs run here
      // first (kit v9: 14 of 132 gates, among them games that imported file:///C:/...); a copy behind GitHub isn't judged
      let text = '';
      try { text = fs.readFileSync(quick, 'utf8'); } catch { /* no quick check: the run below records the crash */ }
      if (!/\brunGate\s*\(/.test(text)) {
        pre = [staleCheck()];
        if (pre[0].pass) pre.push(pcPathCheck());
        pre = pre.filter((x) => !x.pass);
      }
      if (!pre.length) r = spawnSync(process.execPath, [quick], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 27, env });
    } finally { fs.rmSync(LOCK, { force: true }); }
    last = readJson(LAST);
    if (pre.length) {
      last = { result: 'FAIL', at: new Date().toISOString(), fp, name, by: 'stop-hook', items: pre.map((x) => ({ name: x.name, pass: false, why: x.why })) };
      fs.writeFileSync(LAST, JSON.stringify(last, null, 1));
    } else if (!(last?.fp === fp)) { // a quick check that doesn't stamp (or crashed before it could): record its exit code here
      last = { result: r.status === 0 ? 'PASS' : 'FAIL', at: new Date().toISOString(), fp, name, by: 'stop-hook', items: [{ name: 'quick-check.mjs', pass: r.status === 0, why: `${r.stdout || ''}${r.stderr || ''}`.trim().split(/\r?\n/).slice(-20).join('\n') }] };
      fs.writeFileSync(LAST, JSON.stringify(last, null, 1));
    }
  }
}
if (RUN_ONLY) process.exit(0);
if (last.result === 'PASS') { fs.rmSync(FAILS, { force: true }); process.exit(0); }
// the code changed while this ran in the background: waking the chat about an older version would waste a turn
if (rewake && fingerprint() !== fp) process.exit(0);

// One block per version: an unchanged version re-reports the same saved FAIL, so blocking again only re-reads the chat
// (Flopdunk Brawl 2026-11-10: 8 such repeats on a 400k-token chat). Changed source = a new version = a fresh block.
if (readJson(FAILS, {}).fp === fp) {
  console.log(JSON.stringify({ systemMessage: `${name} gate still FAILS on an unchanged version (${fp}). The chat stopped; it must tell Tyler what is broken.` }));
  process.exit(0);
}
fs.writeFileSync(FAILS, JSON.stringify({ fp }));
const report = (last.items || []).filter((i) => !i.pass).map((i) => `FAIL ${i.name}\n    ${String(i.why || '').replace(/\n/g, '\n    ')}`).join('\n').slice(0, 4000);
const reason = `${rewake ? 'Your last reply is already out: this gate ran after it, in the background. ' : ''}${name} gate FAILED (version ${fp}). Fix it before you finish; never weaken a check to make it pass unless the check itself is wrong (then say so to Tyler). If you cannot fix it in this reply, stop and tell Tyler what is still failing: finishing again with no code change is let through.\n${report}\nRerun: node scripts/quick-check.mjs`;
// exit 2 with the reason on stderr wakes the chat (asyncRewake); the JSON answers a caller that waits (gate-before-reply)
if (rewake) { process.stderr.write(`${reason}\n`); process.exit(2); }
console.log(JSON.stringify({ decision: 'block', reason }));
