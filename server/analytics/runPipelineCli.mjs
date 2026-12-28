import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const candidates = [
  resolve('analytics/.venv/Scripts/python.exe'),
  resolve('analytics/.venv/bin/python'),
];
const pythonBin = candidates.find((candidate) => existsSync(candidate)) || 'python';
const scriptPath = resolve('analytics/run_pipeline.py');
const args = [scriptPath, ...process.argv.slice(2)];

const child = spawn(pythonBin, args, {
  stdio: 'inherit',
  env: process.env,
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});

child.on('error', (error) => {
  console.error(`Failed to launch analytics pipeline (${pythonBin}): ${error.message}`);
  process.exit(1);
});
