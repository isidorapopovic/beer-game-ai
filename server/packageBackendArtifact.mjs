import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const RUNTIME_FILES = Object.freeze([
  'server/secureApp.mjs',
  'server/index.mjs',
  'server/gameRoutes.mjs',
  'server/gemini.mjs',
  'server/workflows.mjs',
  'server/aiPolicy.mjs',
  'server/aiUsageLedger.mjs',
  'server/aiToolCallLog.mjs',
  'server/coachContexts.mjs',
  'server/securityLog.mjs',
  'server/db/sqliteAdapter.mjs',
  'server/db/migrator.mjs',
  'server/db/gameRepository.mjs',
  'server/multiplayer/aiTurnScheduler.mjs',
  'server/multiplayer/roomEventBroker.mjs',
  // Only the lightweight Node OLTP-to-landing exporter belongs in the web runtime.
  'server/analytics/sessionExporter.mjs',
  'src/agent/aiLimits.ts',
  'src/agent/participantContext.ts',
  'src/agent/taskInput.ts',
  'src/agent/agentEvents.ts',
  'src/agent/boundedAgent.ts',
  'src/agent/decisionCoach.ts',
  'src/agent/candidateOrderSimulation.ts',
  'src/agent/gameAnalyst.ts',
  'src/agent/scenarioGenerator.ts',
  'src/game/gameEngine.ts',
  'src/game/gameConfig.ts',
  'src/game/simulationStep.ts',
  'src/game/aiRolePolicy.ts',
]);

function parseArgs(argv) {
  let outDir = null;
  let distDir = join(REPO_ROOT, 'dist');
  let smoke = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--out') {
      outDir = argv[++index] ?? null;
      if (!outDir) throw new Error('--out requires a directory path.');
    } else if (arg === '--dist') {
      const value = argv[++index];
      if (!value) throw new Error('--dist requires a directory path.');
      distDir = resolve(value);
    } else if (arg === '--smoke') {
      smoke = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { outDir: outDir ? resolve(outDir) : null, distDir, smoke };
}

function collectFilesRecursively(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursively(fullPath));
    } else {
      results.push(fullPath);
    }
  }
  return results;
}

function assertCleanArtifact(artifactDir, expectedMigrations) {
  assert.ok(
    !existsSync(join(artifactDir, 'analytics')),
    'Packaged web artifact must NOT contain the Python analytics/ directory.',
  );

  const packagedFiles = collectFilesRecursively(artifactDir);
  const pythonFiles = packagedFiles.filter((file) => file.endsWith('.py'));
  assert.equal(
    pythonFiles.length,
    0,
    `Packaged web artifact must NOT contain Python files: ${pythonFiles.join(', ')}`,
  );

  for (const migration of expectedMigrations) {
    const target = join(artifactDir, 'server', 'db', 'migrations', migration);
    assert.ok(existsSync(target), `Missing SQL migration in artifact: ${migration}`);
  }
}

function packageArtifact(targetDir) {
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });

  for (const relPath of RUNTIME_FILES) {
    const source = join(REPO_ROOT, relPath);
    assert.ok(existsSync(source), `Missing required runtime file: ${relPath}`);
    const destination = join(targetDir, relPath);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(source, destination);
  }

  const migrationsSourceDir = join(REPO_ROOT, 'server', 'db', 'migrations');
  const migrations = readdirSync(migrationsSourceDir)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  assert.ok(migrations.length > 0, 'Expected at least one .sql migration file.');

  const migrationsDestDir = join(targetDir, 'server', 'db', 'migrations');
  mkdirSync(migrationsDestDir, { recursive: true });
  for (const fileName of migrations) {
    cpSync(join(migrationsSourceDir, fileName), join(migrationsDestDir, fileName));
  }

  writeFileSync(
    join(targetDir, 'package.json'),
    JSON.stringify(
      {
        type: 'module',
        engines: {
          node: '>=24.0.0 <25.0.0',
        },
        scripts: {
          start: 'node server/secureApp.mjs',
        },
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
  writeFileSync(join(targetDir, '.node-version'), '24\n', 'utf8');

  assertCleanArtifact(targetDir, migrations);

  return {
    packagedFiles: RUNTIME_FILES.length + migrations.length + 2,
    migrations,
  };
}

function getAvailablePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createNetServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (!address || typeof address === 'string') {
        probe.close(() => reject(new Error('Could not resolve ephemeral port.')));
        return;
      }
      probe.close((err) => {
        if (err) reject(err);
        else resolvePort(address.port);
      });
    });
  });
}

async function waitForReady(baseUrl, child, getLogs, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `Packaged server exited early with code ${child.exitCode}.\n${getLogs()}`,
      );
    }
    try {
      const res = await fetch(`${baseUrl}/api/agent/status`);
      if (res.ok) return res;
      lastError = new Error(`Unexpected status HTTP ${res.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(
    `Timed out waiting for packaged server at ${baseUrl}: ${lastError?.message}\n${getLogs()}`,
  );
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolveExit) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore if already exited.
      }
    }, 3_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolveExit();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolveExit();
    }
  });
}

async function runSmokeCheck(artifactDir, distDir) {
  assert.ok(
    existsSync(join(distDir, 'index.html')),
    `Built frontend dist/index.html not found at "${distDir}". Run npm run build first.`,
  );

  const smokeRoot = mkdtempSync(join(tmpdir(), 'beer-game-artifact-smoke-'));
  const smokeAppDir = join(smokeRoot, 'app');
  const smokeDataDir = join(smokeRoot, 'runtime');
  const dbPath = join(smokeDataDir, 'var', 'data', 'beer-game.sqlite');
  let child = null;
  let logs = '';

  try {
    // Copy into an isolated smoke dir so the packaged artifact stays 100% pristine.
    cpSync(artifactDir, smokeAppDir, { recursive: true });
    cpSync(distDir, join(smokeAppDir, 'dist'), { recursive: true });

    const port = await getAvailablePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, ['server/secureApp.mjs'], {
      cwd: smokeAppDir,
      env: {
        ...process.env,
        PORT: String(port),
        HOST: '127.0.0.1',
        GAME_DB_PATH: dbPath,
        ANALYTICS_LANDING_DIR: join(smokeDataDir, 'landing'),
        ANALYTICS_BENCHMARKS_PATH: join(smokeDataDir, 'serving', 'cohort_benchmarks.json'),
        AI_USAGE_LEDGER_PATH: join(smokeDataDir, 'ai-usage.json'),
        AI_TOOL_LOG_ENABLED: 'false',
        GEMINI_API_KEY: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk) => {
      logs += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      logs += chunk.toString();
    });

    const statusRes = await waitForReady(baseUrl, child, () => logs);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.provider, 'gemini', 'Expected /api/agent/status provider to be gemini.');

    const homeRes = await fetch(`${baseUrl}/`);
    assert.equal(homeRes.status, 200, 'Expected GET / to return 200.');
    const homeHtml = await homeRes.text();
    assert.match(homeHtml, /<!doctype html/i, 'Expected HTML document on GET /.');
    assert.ok(homeRes.headers.get('content-security-policy'), 'Expected CSP header on GET /.');

    const createRoomRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roles: {
          retailer: 'human',
          wholesaler: 'ai',
          distributor: 'ai',
          factory: 'ai',
        },
        host: {
          role: 'retailer',
          sessionId: 'session_00000000-0000-4000-8000-000000000001',
          displayLabel: 'SmokeTester',
        },
        demandSequence: [4, 4, 8],
      }),
    });
    assert.equal(
      createRoomRes.status,
      201,
      `Expected POST /api/rooms to return 201, got ${createRoomRes.status}: ${await createRoomRes.clone().text()}`,
    );
    const room = await createRoomRes.json();
    assert.ok(room.game?.id, 'Expected game.id in room creation response.');
    assert.ok(room.game?.joinCode, 'Expected game.joinCode in room creation response.');
    assert.ok(room.playerToken, 'Expected playerToken in room creation response.');

    const moveRes = await fetch(`${baseUrl}/api/rooms/${room.game.joinCode}/moves`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${room.playerToken}`,
      },
      body: JSON.stringify({
        roundNumber: 1,
        role: 'retailer',
        orderQuantity: 4,
      }),
    });
    assert.ok(
      moveRes.status === 200 || moveRes.status === 201,
      `Expected POST /api/rooms/:code/moves to succeed, got ${moveRes.status}: ${await moveRes.clone().text()}`,
    );

    const benchRes = await fetch(`${baseUrl}/api/analytics/benchmarks`);
    assert.equal(benchRes.status, 200, 'Expected GET /api/analytics/benchmarks to return 200.');
    const benchBody = await benchRes.json();
    assert.equal(benchBody.available, false, 'Expected benchmarks available: false before Spark runs.');

    assert.ok(existsSync(dbPath), `Expected SQLite DB file to be created at ${dbPath}.`);
  } finally {
    if (child) await stopChild(child);
    rmSync(smokeRoot, { recursive: true, force: true });
  }
}

async function main() {
  const { outDir, distDir, smoke } = parseArgs(process.argv.slice(2));
  const managedTemp = outDir === null;
  const targetDir = outDir ?? mkdtempSync(join(tmpdir(), 'beer-game-backend-artifact-'));

  try {
    const summary = packageArtifact(targetDir);
    if (smoke) {
      await runSmokeCheck(targetDir, distDir);
    }
    console.log(
      JSON.stringify(
        {
          ...summary,
          smokePassed: smoke,
          artifactDir: managedTemp ? null : targetDir,
        },
        null,
        2,
      ),
    );
  } finally {
    if (managedTemp) {
      rmSync(targetDir, { recursive: true, force: true });
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
