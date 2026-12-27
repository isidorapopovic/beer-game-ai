# Production deployment

This guide describes the Render production service and the GitHub Actions deployment path. Repository code does not contain Render credentials or change provider/repository settings; configure those manually as described below.

## Application shape

Run one Node.js 24 web service from the repository root. `npm run build` creates the React frontend under `dist/`; `npm start` runs `server/secureApp.mjs`, which serves those files and forwards `/api/*` requests to the existing Gemini API handler. The frontend uses same-origin `/api/...` URLs, so the application does not need a separate frontend service or CORS configuration.

Render service commands:

- Build: `npm ci && npm run build`
- Start: `NODE_ENV=production npm start`
- Health check path: `/api/agent/status`
- Node.js: pin major version 24 in Render's Node version configuration.

The Render health check reuses the existing status route. It indicates that the HTTP process responds; the post-deploy GitHub smoke check also requires its JSON `configured` field to be `true`. The endpoint only reports server configuration and does not call Gemini. A local smoke test can use a dummy nonempty key to exercise this readiness response without making a provider request.

## Production runtime changes

- The production server now reads Render's injected `PORT` (with 3001 as the local default) and binds to `0.0.0.0` so Render's router can reach it.
- Browser Origin checks allow the exact configured `PUBLIC_ORIGIN`. During local development, localhost origins remain allowed. Production requires `PUBLIC_ORIGIN` and requires it to be an HTTPS origin with no path.
- Startup and shutdown messages are written as small JSON records to stdout/stderr. They include no API key. SIGTERM and SIGINT stop accepting new connections and allow Node to close the server cleanly.
- The backend keeps the existing security headers, safe static path handling, status route, request validation and API key handling. No new endpoint or production dependency was added.

## Environment variables

Set values in Render's service environment settings. Never commit real values or put server secrets in a `VITE_` variable.

| Variable | Requirement | Purpose |
| --- | --- | --- |
| `GEMINI_API_KEY` | Required for AI functionality; secret | Credential used only by the Node backend for Gemini requests. Store it as a provider secret. |
| `PUBLIC_ORIGIN` | Required in production; not secret | Exact public HTTPS origin, such as `https://your-service.onrender.com`, with no path or trailing slash. Used to allow same-origin browser POSTs and reject other browser origins. |
| `PORT` | Supplied by Render; do not set manually | Port the web process listens on. Local default is 3001. |
| `NODE_ENV` | Set in Render's start command, not the build environment | `NODE_ENV=production npm start` enables production Origin requirements without causing npm to omit the Vite and TypeScript build dependencies during `npm ci`. |
| `GEMINI_MODEL` | Optional | Defaults to the supported `gemini-3.1-flash-lite` profile. Other model values are rejected by existing policy. |
| `AI_DAILY_BUDGET_USD` | Optional | Estimated per-process daily budget; defaults to 1 and cannot exceed 1. This is an application estimate, not a Gemini billing cap. |
| `AI_USAGE_LEDGER_PATH` | Optional | Defaults to `.local/ai-usage.json`. Keep this on persistent storage. |
| `AI_COST_RECONCILIATION_VERIFIED` | Optional | Defaults to `false`; leave false until the existing billing accounting has been verified with real usage. |
| `AI_TOOL_LOG_ENABLED` | Optional | Defaults to `false`. Enable only with a clear need and a data retention plan. |
| `AI_TOOL_LOG_PATH` | Optional | Defaults to `.local/ai-tool-calls.jsonl`; the logger requires a private local path. |
| `AI_TOOL_LOG_MODE` | Optional | Defaults to `live`; existing accepted modes are `live`, `mock-test`, and `development`. |
| `AI_SECURITY_LOG_ENABLED` | Optional | Defaults to disabled. If enabled, the existing security event logger writes a bounded local file. |
| `AI_SECURITY_LOG_PATH` | Optional | Defaults to `.local/security-events.jsonl`. |

## Filesystem and scaling

The usage ledger is written by the backend and preserves daily request and estimated-spend reservations. Render's ordinary filesystem is ephemeral, so attach a persistent disk and mount it at the service root's `.local` directory. Keep `AI_USAGE_LEDGER_PATH` on that mount. The tool-call and security logs are also local files when enabled; mounting `.local` preserves them too.

Keep this first deployment at one instance. The app's ledger is a local file and the in-flight request guard is process-local. A Render persistent disk is attached to one service instance and prevents scaling that service to multiple instances. A disk-backed Render deploy also has a short interruption while the old instance stops before its replacement starts. If future traffic requires multiple instances or high availability, first move usage accounting to shared storage with atomic concurrency controls; do not simply add replicas.

The default application logs are startup/shutdown records, and Render captures process stdout/stderr. Detailed file logging remains disabled by default. The application does not require a database or uploaded-file storage for its current game runtime.

## Local production smoke test

Run from the repository root in PowerShell. This builds the production frontend, runs the production server (not Vite), and checks the page, status route and a same-origin API request without a Gemini key or provider call:

```powershell
npm ci
npm run typecheck
npm test
npm run build

$env:NODE_ENV = 'production'
$env:PUBLIC_ORIGIN = 'https://production-smoke.example'
$env:PORT = '4317'
$previousGeminiApiKey = [Environment]::GetEnvironmentVariable('GEMINI_API_KEY', 'Process')
$env:GEMINI_API_KEY = ''
$server = Start-Process -FilePath 'node' -ArgumentList 'server/secureApp.mjs' -PassThru -WindowStyle Hidden
try {
  Start-Sleep -Seconds 2
  curl.exe --silent --show-error --output NUL --write-out "page HTTP %{http_code}`n" 'http://127.0.0.1:4317/'
  curl.exe --silent --show-error 'http://127.0.0.1:4317/api/agent/status'
  curl.exe --silent --show-error --output NUL --write-out "configured origin POST HTTP %{http_code}`n" `
    --request POST --header 'Content-Type: application/json' --header "Origin: $env:PUBLIC_ORIGIN" `
    --data '{}' 'http://127.0.0.1:4317/api/agent/run'
  curl.exe --silent --show-error --output NUL --write-out "untrusted origin POST HTTP %{http_code}`n" `
    --request POST --header 'Content-Type: application/json' --header 'Origin: https://attacker.invalid' `
    --data '{}' 'http://127.0.0.1:4317/api/agent/run'
} finally {
  Stop-Process -Id $server.Id -ErrorAction SilentlyContinue
  Remove-Item Env:NODE_ENV,Env:PUBLIC_ORIGIN,Env:PORT -ErrorAction SilentlyContinue
  [Environment]::SetEnvironmentVariable('GEMINI_API_KEY', $previousGeminiApiKey, 'Process')
}
```

The page should return HTTP 200, and the status request should return `configured: false`, because this test deliberately has no key. The configured-origin POST should return HTTP 400 for the intentionally incomplete `{}` body (showing it passed the Origin check); the untrusted-origin POST should return HTTP 403. Neither request can reach Gemini because the request body is invalid. The automated test `E04 production API allows its configured HTTPS origin and rejects other origins` verifies the Origin policy with a valid coach-context request and no Gemini call. Do not add a real API key to this smoke test.

## Verification performed

On 2026-12-27 with Node.js `v24.21.0` and npm `11.19.0`:

| Check | Result |
| --- | --- |
| `npm ci` | Passed. npm printed the existing unapproved `esbuild` install-script warning and reported one moderate and one critical advisory on the current `origin/main` dependency lockfile. No dependencies were changed in this production-readiness branch. |
| `npm run typecheck` | Passed. |
| `npm test` | Passed: 501 tests, including the new production Origin test. |
| `npm run build` | Passed; Vite generated `dist/index.html` plus CSS and JavaScript assets. |
| Built production server smoke test | Passed with no Gemini key: `/` returned 200; `/api/agent/status` returned `configured: false`; a POST carrying the configured origin passed the Origin check and returned 400 for invalid `{}` input; the same POST from an untrusted origin returned 403. No Gemini API request was made. |

The npm audit findings were reported during `npm ci`; this branch does not include the separate dependency remediation. Review the current main-branch lockfile security state before a public release.

The post-deploy probe was also exercised locally against the built production server using a dummy, nonempty `GEMINI_API_KEY` value. The frontend returned HTTP 200 with the HTML document, and `/api/agent/status` returned HTTP 200 with `provider: gemini` and `configured: true`. This exercised the readiness predicate without making a Gemini call. The local server used HTTP loopback; the public HTTPS/TLS probe can only be verified against the configured Render service after a reviewed deployment.

## Delivery and security limitations

The CD workflow creates matching-SHA frontend and backend artifacts, then its deployment job asks Render's Git-backed service to build and deploy the exact workflow commit. Render does not accept these GitHub artifacts as service input, so it rebuilds that source commit. The workflow requires the build and both artifact uploads to succeed first, but Render's own output is not byte-for-byte the downloaded GitHub artifact. Deploying those exact artifact bytes would require a provider-supported artifact/image input and a different packaging route.

## Automated deployment from GitHub Actions

The `deploy` job in [`.github/workflows/cd.yml`](../.github/workflows/cd.yml) runs after the existing `build` job. That prerequisite includes dependency installation, the production frontend build, output checks, and successful uploads of both matching-SHA artifacts. The deployment job calls Render's [Trigger Deploy API](https://api-docs.render.com/reference/create-deploy) with `commitId` set to the commit SHA that triggered the workflow. It polls the deployment until Render reports `live` or a failure state, and verifies that Render's live commit SHA matches the requested SHA. A Render API error, failed build/release, mismatch, or timeout fails the GitHub Actions job.

The post-deploy smoke step reads `PUBLIC_APP_URL` from the production environment's variables. It retries the HTTPS frontend and existing `/api/agent/status` route up to 12 times, with a 5-second pause and per-request connect/overall timeouts. It requires HTTP 200 and an HTML document from `/`, then HTTP 200 plus `provider: gemini` and `configured: true` from the status route. It does not send a Gemini workflow request, and writes response bodies only to the runner's temporary directory. Exhausting retries fails the deploy job even if Render previously reported the deploy as live.

Render should have automatic deploys turned **Off** for this service. Otherwise a provider-side deploy can race with the API-triggered deploy. GitHub Actions serializes runs with the `production-render` concurrency group and does not cancel an active production run. A newer waiting run can replace an older pending run; after the active run completes, the latest queued commit can deploy.

### Configure the GitHub production environment

Set these values manually in GitHub; no credentials belong in the repository:

1. Open repository **Settings → Environments**, create an environment named `production`, and limit its deployment branch to `main`.
2. Optionally configure required reviewers. When enabled, GitHub pauses at the deploy job after the build and artifact uploads have passed, and waits for reviewer approval.
3. Add `RENDER_API_KEY` as an environment **secret**. In Render, create a scoped key with only **Deploys: Run** in the workspace containing the service. Render's [deploy-only key guide](https://render.com/articles/creating-a-deploy-only-render-api-key-for-ci) notes this scope also permits cancelling and rolling back deploys, so limit who can administer the GitHub environment.
4. Add `RENDER_SERVICE_ID` as an environment **variable**. This is the Render web service identifier (typically `srv-...`), not a secret.
5. Add `PUBLIC_APP_URL` as an environment **variable**, for example the service's public `https://...onrender.com` origin with no path.
6. In Render, turn automatic deploys off and confirm the service is connected to this repository's `main` branch. Keep its Node.js 24, build, start, health-check, disk, and application environment configuration as described above.

The workflow job declares `environment: production`; therefore it can access the environment secret/variable only when the environment permits that deployment. The workflow grants the deploy job no GitHub token permissions (`permissions: {}`); it only needs the Render credential for its HTTPS API calls. Repository checkout and artifact creation remain in the separate build job, which retains the existing read-only `contents: read` permission.

### What happens after a pull request is merged

1. The Protect main ruleset requires the existing CI `install` check before merging a pull request.
2. The merge creates a push to `main`, which starts `cd.yml`; pull request events do not match its trigger.
3. The build job installs the lockfile dependencies, builds and validates the frontend, packages the backend, then uploads both artifacts named with the full commit SHA. Any failure stops the workflow before deployment.
4. The deploy job (after any configured production environment approval) requests that Render deploy the same full commit SHA. Render performs its own source build because this Git-backed service cannot use the uploaded GitHub artifacts.
5. GitHub Actions waits for Render's final state and checks the live commit. A failed or mismatched deployment is visible as a failed job/run in Actions; inspect Render deploy logs for provider-side details.

This is Continuous Deployment: a successful merge to `main` leads automatically to a production deployment, subject to any GitHub environment approval. The earlier artifact-only workflow was Continuous Delivery because it prepared downloadable files but did not publish them to a live service.

## Failure diagnosis

| Failure category | Where it appears | What to inspect |
| --- | --- | --- |
| Build failure | `build` job, before packaging | Find the first failed `npm ci`, `npm run build`, or build-output validation step. No deployment is requested. |
| Artifact packaging failure | `build` job's backend package or either upload step | Check the package file list, runner temporary staging path, and upload action's missing-file/error output. No deployment is requested unless both artifact uploads succeed. |
| Render deployment failure | `deploy` job's trigger/monitor step | Check the API response, deployment ID/status in Actions, then open that deploy in Render and inspect its build/deploy logs. |
| Application startup failure | Render deploy logs and health-check result | Confirm the process start command, `PORT` binding, `PUBLIC_ORIGIN`, required runtime environment, and configured `/api/agent/status` health-check path. Render may keep the previous healthy deploy serving traffic when a new instance fails its health check. |
| Post-deployment verification failure | `Verify production HTTPS endpoints` step after Render reports `live` | Check `PUBLIC_APP_URL`, public TLS/DNS, frontend response/content, and `/api/agent/status`. The job is failed even though Render may have the new commit live; inspect Render and the public service before deciding whether to roll back. |

The public status route reports configuration readiness, not Gemini account validity or a successful Gemini request. This check intentionally avoids spending tokens or exposing provider errors or secrets.

## Manual recovery and rollback

For an incident, first inspect the production deployment and smoke-check logs. If the current release is unhealthy, use Render's service dashboard rather than a GitHub workflow:

1. Open the Render service's **Deploys** page and identify the most recent earlier successful deploy that was serving correctly.
2. If Render offers **Rollback** for that deploy, select it and confirm. Render's [rollback process](https://render.com/docs/rollbacks) starts a new rollback deploy using its retained build artifact and selected configuration; the current version remains in place until the rollback deploy succeeds.
3. Watch the rollback deploy and repeat the public frontend/status smoke checks. Keep automatic deploys off while diagnosing the bad release, then deploy a corrected commit when ready.
4. If the target is no longer eligible for rollback, manually deploy a known-good commit SHA from the Render dashboard (or use the Render API with the same SHA). Confirm the intended SHA is live and keep automatic deploys off until the incident is resolved.

Render rollback eligibility depends on a prior successful deploy and retention of its Render build artifact. Render documents build retention by workspace plan and a seven-day expiry for builds of free web services, except the currently live build. The GitHub artifacts in this repository also expire after seven days, but Render does not consume them and they do not extend Render's rollback window. The Git commit remains in the repository, so an older version can be rebuilt from its SHA if its Render build has expired; this is slower than reusing a retained Render build. No separate GitHub release artifact retention is needed for the initial manual rollback approach. Consider a longer-lived release/archive process only if recovery must work independently of Render's build retention and repository history.

Render dashboard rollback disables provider auto-deploys. A rollback does not restore persistent-disk contents, and it does not revert every saved service setting; check environment/config changes separately. This application has no database migration rollback concern, but its `.local` usage ledger persists on the attached disk and is not rolled back with code. A failed GitHub post-deploy smoke check does not automatically roll back production; use this manual procedure after checking whether the live version is actually unhealthy.

The current API has no user authentication. Origin validation protects browser-origin boundaries but does not authenticate direct clients. Existing per-process request limits and the estimated local daily allowance are useful guardrails, not a public API abuse or billing guarantee. Before broad public access, decide on user/edge rate limits and set separate Gemini-side quota and billing controls. Keep the API key in Render's secret settings and never in the frontend, Git, artifacts, build logs or application log messages.

The Render service settings, GitHub production environment, API key, service ID and public URL must be checked in their respective dashboards. The workflow implementation alone cannot confirm those external settings or secret values. The smoke check can establish HTTPS reachability, static frontend delivery and backend configuration readiness, but it cannot prove Gemini credentials are valid or that a paid provider call will succeed.
