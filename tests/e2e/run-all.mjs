// Run every real-Chrome E2E suite in parallel (each file gets its own browser,
// temporary profile, fixture server random port, and screenshot/temp paths).
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TESTS = [
  'run.mjs',
  'filename-check.mjs',
  'recovery.mjs',
  'job-actions.mjs',
  'x-attribution.mjs',
  'x-naming.mjs',
  'meetube.mjs',
  'site-adapters.mjs',
  'overlay-quality.mjs',
  'open-file.mjs',
  'budget-guard.mjs',
];
// Local machines run all suites at once. CI runners have far fewer cores;
// capping there avoids starving Chrome renderers while remaining parallel.
const defaultConcurrency = process.env.CI ? Math.min(4, TESTS.length) : TESTS.length;
const requested = Number(process.env.VDH_E2E_CONCURRENCY) || defaultConcurrency;
const concurrency = Math.max(1, Math.min(TESTS.length, requested));
const verbose = process.env.VDH_E2E_VERBOSE === '1';
const queue = [...TESTS]; const results = [];
const globalStart = Date.now();
console.log(`Running ${TESTS.length} E2E suites with concurrency ${concurrency}...`);

function runOne(file) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [path.join(HERE, file)], { cwd: path.resolve(HERE, '../..'), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); if (stdout.length > 200_000) stdout = stdout.slice(-200_000); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); if (stderr.length > 100_000) stderr = stderr.slice(-100_000); });
    child.on('error', (error) => { stderr += `\nspawn error: ${error.message}`; });
    child.on('close', (code, signal) => {
      const ms = Date.now() - started; const ok = code === 0;
      results.push({ file, ok, code, signal, ms, stdout, stderr });
      console.log(`${ok ? 'PASS' : 'FAIL'} ${file} (${(ms / 1000).toFixed(1)}s)`);
      if (verbose && ok) console.log(stdout.trim().split('\n').slice(-12).join('\n'));
      if (!ok) {
        console.error(`\n----- ${file} stdout tail -----\n${stdout.trim().slice(-5000)}`);
        if (stderr.trim()) console.error(`\n----- ${file} stderr tail -----\n${stderr.trim().slice(-3000)}`);
      }
      resolve();
    });
  });
}

await Promise.all(Array.from({ length: concurrency }, async () => {
  while (queue.length) await runOne(queue.shift());
}));
results.sort((a, b) => TESTS.indexOf(a.file) - TESTS.indexOf(b.file));
const failed = results.filter((result) => !result.ok);
console.log(`\nE2E summary: ${results.length - failed.length}/${results.length} passed in ${((Date.now() - globalStart) / 1000).toFixed(1)}s`);
for (const result of results) console.log(`  ${result.ok ? 'PASS' : 'FAIL'} ${result.file} ${(result.ms / 1000).toFixed(1)}s${result.signal ? ` signal=${result.signal}` : ''}`);
if (failed.length) process.exitCode = 1;
