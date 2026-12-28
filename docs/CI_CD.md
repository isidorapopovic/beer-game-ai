# Continuous Integration (CI)

Continuous Integration (CI) automatically checks proposed code changes. It gives the team an early signal when type checking, automated tests, or the production build fails, before a pull request is merged.

## When the workflow runs

The workflow runs for pull requests whose target branch is `main`. It does not currently run for ordinary pushes, scheduled events, or deployments.

## Workflow configuration, line by line

The workflow is defined in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml). Here is what each configuration section and step means:

| YAML line or setting | What it does |
| --- | --- |
| `name: CI` | Gives the workflow the name shown in the GitHub Actions page. |
| `on:` | Starts the event configuration that tells GitHub when to run this workflow. |
| `pull_request:` | Runs the workflow in response to pull request activity. |
| `branches:` | Starts the list of target branches for this pull request trigger. |
| `- main` | Selects `main` as the target branch. |
| `permissions:` | Sets the access granted to the workflow token. |
| `contents: read` | Gives the workflow read access to repository files, which is enough to check out and test code. |
| `concurrency:` | Groups runs so newer work can replace outdated work for the same pull request. |
| `group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}` | Builds a group name from the workflow and pull request number. The fallback uses the Git ref when there is no pull request number. |
| `cancel-in-progress: true` | Cancels an older in-progress run in the same group when a newer run starts. |
| `jobs:` | Begins the list of jobs GitHub will run. |
| `install:` | Sets the job identifier. The `Protect main` ruleset requires a status check with this exact name, so keep it unchanged. |
| `runs-on: ubuntu-latest` | Runs the job on a GitHub-hosted Ubuntu runner. |
| `timeout-minutes: 15` | Stops the job if it runs longer than 15 minutes. |
| `steps:` | Begins the ordered list of actions and commands in the job. |
| `name: Check out repository` | Labels the first step in the Actions log. |
| `uses: actions/checkout@v7` | Uses the current v7 action line to download the repository contents onto the runner. Its action code runs on Node.js 24. |
| `name: Set up Node.js` | Labels the Node setup step. |
| `uses: actions/setup-node@v7` | Uses the current v7 action line to install and configure Node.js for later steps. Its action code runs on Node.js 24. |
| `with:` | Starts the inputs passed to the Node setup action. |
| `node-version: 24` | Selects Node.js 24 for the project commands such as `npm ci`, tests, and build. This is separate from the Node.js runtime used internally to execute the setup action. |
| `cache: npm` | Enables the npm download cache through the Node setup action. It caches downloaded package data, not the installed `node_modules` directory. |
| `cache-dependency-path: package-lock.json` | Uses the lockfile to calculate the cache key. When the lockfile changes, a different cache is used. |
| `name: Install dependencies` | Labels the dependency installation step. |
| `run: npm ci` | Installs the exact dependency versions in `package-lock.json`. `npm ci` starts with a clean dependency install. |
| `name: Type check` | Labels the TypeScript check step. |
| `run: npm run typecheck` | Runs the repository's TypeScript project check. A TypeScript error fails the job. |
| `name: Run automated tests` | Labels the automated test step. |
| `run: npm test` | Runs the project's automated Node.js tests, including the security test files covered by the test command. The tests use local fixtures and mocks rather than real Gemini API calls. |
| `name: Build production assets` | Labels the production build step. |
| `run: npm run build` | Compiles TypeScript and asks Vite to create production frontend assets. This verifies that the app can build; it does not deploy those assets. |

Steps run in order. If dependency installation, type checking, tests, or the production build fails, later steps in the job do not run and the `install` status check fails.

The official [`actions/checkout` releases](https://github.com/actions/checkout/releases) currently list v7.0.1 as latest, and [`actions/setup-node` releases](https://github.com/actions/setup-node/releases) list v7.2.0 as latest. The workflow uses their `@v7` major tags. Both releases declare the Node.js 24 action runtime. That runtime runs the action's JavaScript; it does not choose the Node version for the app commands. `node-version: 24` separately selects the project toolchain.

## Protect main ruleset

The active repository ruleset named **Protect main** was re-read during this final review. It applies to the default branch, requires pull requests, and strictly requires the status check **`install`** (the CI job identifier above). It also prevents branch deletion and non-fast-forward updates and requires zero approving reviews. GitHub reports that the current user cannot bypass this ruleset.

When `install` fails, GitHub blocks merging. Once the check succeeds for the current pull request commit, the failed-check block clears, subject to any other repository merge requirements.

## CI verification evidence from PR #2

PR #2 (`test/ci-protection-verification` to `main`) was used to verify the required check. The temporary TypeScript probe was removed after each failure. The PR is now closed without being merged.

- **Failure:** [GitHub Actions run 52118868628](https://github.com/isidorapopovic/beer-game-ai/actions/runs/52118868628) failed at **Type check** because a string was assigned to a number. GitHub showed the required `install` check as failed and the pull request merge state as **BLOCKED**.
- **Pass after removing the error:** [GitHub Actions run 52118964951](https://github.com/isidorapopovic/beer-game-ai/actions/runs/52118964951) passed type checking and automated tests. GitHub showed `install` as successful and the pull request merge state as **CLEAN**.

These runs verified that the required status check blocks merging when it fails and that the block clears when the current commit passes. They predate the production build step; the later PR #1 run below verifies the updated workflow including that step.

## Production build verification

After the production build step, Node.js 24 action updates, and addition of the CD workflow, [GitHub Actions run 52129642209](https://github.com/isidorapopovic/beer-game-ai/actions/runs/52129642209) completed successfully on PR #1. For commit `7aebecf645d4a363949a32af93b1e62f0981a50f`, the run shows the `install` job passing dependency installation, type checking, automated tests, and **Build production assets**. This is a CI pull request run, not a CD artifact-upload run.

## Run the checks locally

Use Node.js 24 from the repository root. Run the same install and checks used by CI:

```sh
npm ci
npm run typecheck
npm test
npm run build
```

In Windows PowerShell, if the execution policy blocks the npm PowerShell script, use `npm.cmd`:

```powershell
npm.cmd ci
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
```

The build command runs `tsc -b && vite build`. It checks TypeScript project references and then creates the production assets in `dist/`.

## Continuous Delivery (CD)

The separate workflow is [`.github/workflows/cd.yml`](../.github/workflows/cd.yml). It builds and uploads commit-associated artifacts on pushes to `main`, then asks Render to deploy that same source commit and verifies the public service.

### Trigger and build

- It runs on pushes to `main`, including commits created when a pull request is merged.
- It uses an Ubuntu GitHub-hosted runner, Node.js 24, and the npm cache keyed by `package-lock.json`.
- It installs locked dependencies with `npm ci`, then runs `npm run build`.
- It fails if `dist/index.html` is empty or missing, if `dist/assets/` is missing, or if the assets folder has no files.

### Configured artifacts

When this workflow runs successfully, it is configured to upload two separate artifacts through `actions/upload-artifact@v7`. The configured names contain the full triggering commit SHA and both have a seven-day retention period:

| Artifact | Contents | Intended use |
| --- | --- | --- |
| `frontend-<commit SHA>` | `dist/index.html` and the files under `dist/assets/`; hidden files, environment files, logs, credential-named files, log folders, and source maps are excluded. | Browser-ready frontend assets. |
| `backend-<commit SHA>` | The production server entry point and its imported server modules; the TypeScript game and agent modules those server modules import; and a minimal `package.json` declaring ESM module type. | Backend runtime files for Node.js 24. |

The backend package is staged in the runner's temporary directory from an explicit file list. The staging list excludes `.env`, real environment values, API keys, logs, tests, `node_modules`, and unrelated project files. The backend uses Node built-ins and does not need an npm dependency installation at runtime.

The frontend upload paths share `dist/` as their common root, so its expected archive layout is `index.html` plus `assets/` at the top level. The backend archive is expected to contain `server/`, `src/`, and `package.json` at its top level. To reconstruct an application after downloading matching SHA artifacts, make an application directory, create `dist/`, and extract the frontend archive contents there. Extract the backend archive at the application root, so `dist/`, `server/`, `src/`, and `package.json` are siblings. Run `NODE_ENV=production npm start` with Node.js 24 and provide `GEMINI_API_KEY` through the runtime environment if AI requests are needed. The production server reads `PORT` (default 3001) and binds to `0.0.0.0`; production browser POSTs also require `PUBLIC_ORIGIN` to match the public HTTPS origin. See [Production deployment](PRODUCTION_DEPLOYMENT.md) for the Render runtime settings and local smoke checks. See the official [upload-artifact path documentation](https://github.com/actions/upload-artifact#upload-using-multiple-paths-and-exclusions) for how paths are laid out in the downloaded archive.

### GitHub Actions artifact verification

The CD workflow ran after PR #1 was merged to `main`. [Successful Continuous Delivery run 52135156846](https://github.com/isidorapopovic/beer-game-ai/actions/runs/52135156846) was triggered by a `push` to `main` at merge commit `1bc817d28661e8ed882ae401db755e37f4b2eea0`. Checkout, Node.js setup, `npm ci`, production build, build-output validation, frontend upload, backend packaging, and backend upload all succeeded.

GitHub reported these actual artifact names and retention dates:

| Artifact | Actual name | Uploaded | Expires | Retention |
| --- | --- | --- | --- | --- |
| Frontend | `frontend-1bc817d28661e8ed882ae401db755e37f4b2eea0` | 2026-12-27 16:08:32 UTC | 2027-01-03 16:08:31 UTC | 7 days |
| Backend | `backend-1bc817d28661e8ed882ae401db755e37f4b2eea0` | 2026-12-27 16:08:32 UTC | 2027-01-03 16:08:32 UTC | 7 days |

Both artifacts include the same full merge commit SHA. The downloaded frontend artifact contained exactly:

```text
index.html
assets/index-BcOvqyTq.css
assets/index-C7OevIO7.js
```

The downloaded backend artifact contained exactly:

```text
package.json
server/aiPolicy.mjs
server/aiToolCallLog.mjs
server/aiUsageLedger.mjs
server/coachContexts.mjs
server/gemini.mjs
server/index.mjs
server/secureApp.mjs
server/securityLog.mjs
server/workflows.mjs
src/agent/agentEvents.ts
src/agent/aiLimits.ts
src/agent/boundedAgent.ts
src/agent/candidateOrderSimulation.ts
src/agent/decisionCoach.ts
src/agent/gameAnalyst.ts
src/agent/participantContext.ts
src/agent/scenarioGenerator.ts
src/agent/taskInput.ts
src/game/gameConfig.ts
src/game/gameEngine.ts
```

Inspection found no environment files, logs, credential/secret/token-named files, or source maps. A scan of all 24 downloaded files found no credential-shaped values. The backend package has no third-party runtime dependencies; its `package.json` declares ESM module mode.

The artifacts were downloaded and reconstructed without supplementing them from the repository: frontend files were extracted under `dist/`, and the backend archive was extracted at the app root. A fresh re-download and inspection on 2026-12-27 again found exactly three frontend files and 21 backend files, with no excluded-looking filenames or credential-shaped values. The packaged server started with `GEMINI_API_KEY` unset. `GET /api/agent/status` returned HTTP 200 with `configured: false`, and `GET /` returned HTTP 200 with HTML. No Gemini request was made. The temporary download and reconstruction directory was removed after the smoke test.

The actual downloaded file lists matched the earlier local packaging simulation: three frontend files and 21 backend files. The download-and-reconstruction check additionally verified the GitHub artifact archive layout and that the application starts from the uploaded contents alone.

### Inspect and download artifacts

To download the verified artifacts (they are retained for seven days):

1. Open the repository on GitHub and select **Actions**.
2. Select the **Continuous Delivery** workflow, then open the run for the push to `main` you want.
3. In the run summary, find **Artifacts**. Download `frontend-<commit SHA>` and `backend-<same commit SHA>`.
4. Match the SHA in both names to confirm they came from the same commit. The configured retention period is seven days.

### Local build and packaging verification

On 2026-12-27, `npm ci` completed locally with Node.js `v24.21.0` and npm `11.19.0`, then `npm run build` passed. The install reported the unapproved `esbuild` install script described below. Vite generated `dist/index.html`, one JavaScript asset, and one CSS asset. A local packaging simulation using the workflow's file selections produced three frontend files and 21 backend files. The selected backend modules had no missing relative imports. The uploaded artifacts were later downloaded and verified separately above. The later dependency-security remediation and verification are documented in [Dependency security remediation](DEPENDENCY_SECURITY.md).

### Continuous Deployment

The `deploy` job in `cd.yml` runs only after the `build` job succeeds. The build job includes the production build, output validation, and both SHA-named artifact uploads. The deploy job targets the `production` GitHub environment and requests that Render deploy the exact `github.sha` commit. It then polls Render until the deploy is live or fails and checks that the reported live commit matches the workflow commit. After that, the job retries public HTTPS checks for the frontend and existing `/api/agent/status` route; it does not call Gemini.

### CD workflow configuration, line by line

| YAML setting or step | Purpose |
| --- | --- |
| `name: Continuous Delivery` | Names the workflow in the Actions interface; the workflow now includes deployment after artifact delivery. |
| `on.push.branches: [main]` | Starts this workflow only for a push to `main`, including a merge commit. A pull request event alone cannot deploy production. |
| Workflow `permissions: contents: read` | Grants the build job the minimum GitHub repository access needed by checkout. |
| `concurrency.group: production-render` | Puts production runs in one concurrency group. |
| `cancel-in-progress: false` | Does not interrupt a deployment already running. GitHub keeps at most one running and one pending run in a group; a newer pending run can replace an older pending run. |
| `jobs.build` | Builds and packages the source commit that triggered this push. |
| `runs-on: ubuntu-latest` / `timeout-minutes: 15` | Uses a GitHub-hosted Ubuntu runner and bounds build time. |
| `actions/checkout@v7` | Checks out the triggering commit. |
| `actions/setup-node@v7` | Selects Node.js 24 for npm commands and uses the lockfile-based npm download cache. |
| `npm ci` | Installs the exact dependency tree in `package-lock.json`. |
| `npm run build` | Runs the production TypeScript and Vite build. |
| Build output validation | Requires a non-empty `dist/index.html` and at least one file in `dist/assets/`. |
| Frontend artifact upload | Uploads `dist/index.html` and assets as `frontend-${{ github.sha }}` for seven days, excluding hidden files, env/log/credential-named files, and source maps. |
| Backend package step | Copies an explicit runtime file list into the runner temp directory and writes a minimal ESM `package.json`; it excludes `.env`, logs, tests, `node_modules`, and unrelated project files. |
| Backend artifact upload | Uploads that package as `backend-${{ github.sha }}` for seven days. |
| `jobs.deploy.needs: build` | Prevents deployment until the build, validation, packaging, and both artifact uploads all succeed. |
| `environment.name: production` | Associates the deploy job with GitHub's production environment so environment secrets, variables, branch rules, and optional reviewers can gate it. |
| Deploy-job `permissions: {}` | Gives the deploy job no GitHub token permissions; it calls Render with the separate scoped Render credential. |
| `${{ secrets.RENDER_API_KEY }}` | Supplies the Render API key as a masked environment secret, never as a checked-in literal. |
| `${{ vars.RENDER_SERVICE_ID }}` | Supplies the Render service ID as non-secret environment configuration. |
| Render API `commitId: $GITHUB_SHA` | Tells Render to build/deploy the exact commit that triggered this workflow, rather than whichever commit is latest when Render processes the request. |
| Render deploy polling | Checks the deployment every 10 seconds for up to 30 minutes, fails on Render terminal failure states, and requires Render's live commit ID to equal `GITHUB_SHA`. |
| `${{ vars.PUBLIC_APP_URL }}` | Supplies the public HTTPS origin used for the post-deployment checks; it must have no path. |
| HTTPS frontend smoke check | Retries up to 12 times, requires HTTP 200 and an HTML document, and uses a 5-second connect timeout and 10-second request timeout. |
| Backend readiness smoke check | Retries the existing `/api/agent/status` route with the same timing. It requires HTTP 200, `provider: gemini`, and `configured: true`; it makes no Gemini generation request. |

No third-party deploy action or new npm dependency was added. The deploy job's `curl`, `jq`, and shell utilities come from the Ubuntu runner. The frontend/backend artifacts are not inputs to Render's Git-backed service; Render rebuilds the same source SHA. This means GitHub's artifacts and Render's build correspond to one commit but aren't guaranteed byte-identical.

The Render Git-backed service cannot consume the existing GitHub frontend/backend artifacts directly. They remain useful as retained delivery outputs and must upload successfully before deployment, while Render builds the specified source commit itself. Thus deployment uses the exact validated source commit, but Render's independently produced build is not byte-for-byte the GitHub artifact.

The workflow uses a single production concurrency group and does not cancel an active run. This serializes workflows targeting production and lets the latest queued workflow proceed after the active deployment. Configure Render auto-deploy to **Off** so a separate provider-side deploy cannot race the GitHub Actions deployment.

### Configure GitHub manually before enabling deployment

1. In repository **Settings → Environments**, create an environment named `production`.
2. Restrict deployments to the `main` branch. Add required reviewers if production should wait for a human approval after the build succeeds.
3. Add the environment secret `RENDER_API_KEY`. Create a Render scoped API key with only **Deploys: Run** permission for the workspace containing this service. That scope can also cancel and roll back deployments, so protect access to the GitHub environment.
4. Add the environment variable `RENDER_SERVICE_ID` with the Render web service ID (usually starts with `srv-`). The ID is configuration, not a credential.
5. Add the environment variable `PUBLIC_APP_URL` with the public HTTPS origin and no path. The smoke check uses it for `/` and `/api/agent/status`.
6. In Render service settings, confirm automatic deploys are off. The GitHub job will request the commit explicitly.
7. Confirm the Render service's Git repository and branch point to this repository's `main`, and its Node 24 build/start settings and runtime secrets match [the production deployment guide](PRODUCTION_DEPLOYMENT.md).

Do not put `RENDER_API_KEY` in repository files, workflow YAML, build arguments, or logs. Fork pull requests do not receive this production environment secret, and this workflow has only a `push` trigger for `main`; pull requests cannot invoke the deploy job.

The Render service must have its own automatic deploy setting **Off**; otherwise it can start a provider-side deployment independently of this workflow. The existing provider configuration (service ID, URL, disk, and app environment) is outside Git and must be confirmed in Render's dashboard.

### Delivery versus deployment

Continuous Delivery retains downloadable build artifacts. Continuous Deployment goes one step further and asks Render to publish the merged `main` commit automatically after production build and packaging succeed. GitHub Actions reports a failed Render request, failed Render build/release, a mismatched deployed SHA, or a timeout as a failed deploy job. No repository secrets or settings are included in this code change; configure them manually as above.

The post-deployment smoke check also fails the job if the public frontend or backend status endpoint does not become ready within its retry window. A red smoke-check step can happen after Render has already switched to the new version; inspect the provider's deploy and health logs before deciding whether to use Render's manual rollback. See [Production deployment](PRODUCTION_DEPLOYMENT.md) for failure diagnosis and rollback instructions. Render rollback reuses a retained Render build; the seven-day GitHub artifacts are separate and do not extend that retention.

## Secrets and external services

The CI workflow does not reference GitHub Actions secrets or load `.env`. Its automated tests use mocks and do not require a real Gemini API key, paid API calls, or external provider services. The post-deployment HTTP smoke check is part of the CD workflow; it calls only the frontend and the existing status endpoint, not Gemini's generation API.

## Known limitations and dependency advisories

- CI verifies pull request changes. CD builds and uploads artifacts, deploys the intended source commit to Render, then checks public HTTP readiness. Neither workflow makes a live Gemini generation request or runs browser automation.
- A registry-connected `npm audit --json` on 2026-12-27 found two advisories in development dependencies:
  - **Moderate — `semver@6.3.1` ReDoS** (`GHSA-rfgr-cjwv-66j6`). The dependency path is `@vitejs/plugin-react` → `@babel/core` / `@babel/helper-compilation-targets` → `semver`. The advisory concerns CPU use when crafted, long version-range strings are passed to range-parsing APIs. The project does not directly import `semver`; this is build tooling, so the likely exposure is local development or builds if untrusted ranges reach the parser. The advisory lists `semver@6.3.2` as fixed for the 6.x line. The declared transitive range allows that version, but the lockfile currently pins 6.3.1.
  - **Critical — `vite@7.3.7` network-exposed dev-server RCE** (`GHSA-p4f5-76q4-ffq7`). Vite is a direct development dependency and is used by `npm run dev`, `npm run build`, and local smoke tooling. The advisory says an attacker must be able to reach a Vite dev server that has explicitly been exposed to the network. This repository's Vite config does not set `server.host`; the Vite smoke server binds to `127.0.0.1`. Avoid exposing the dev server until patched. The advisory lists `vite@7.3.8` as fixed for the 7.x line. `package.json` permits that patch, but the lockfile currently pins 7.3.7.
- The same install reported that `esbuild@0.28.2` has an unapproved `postinstall` script (`node install.js`) under npm's `allowScripts` policy. npm skips unapproved dependency install scripts by default. The installed esbuild executable ran successfully and reported version 0.28.2, but this check does not establish that skipping the script is safe in every clean environment. Review and explicitly approve only after checking the package's script and clean-install behavior. No approval policy or dependencies have been changed as part of this CI work.
- A fresh `npm audit --json` in this final review confirmed the same two advisories and reported `fixAvailable: true` for both: one moderate transitive `semver@6.3.1` issue and one critical direct development dependency `vite@7.3.7` issue. `npm explain semver` confirmed paths through `@babel/core` and `@babel/helper-compilation-targets`, under `@vitejs/plugin-react`; `npm explain vite` confirmed the direct root dev dependency. The dependency remediation branch is separate and has not been merged into this `main` base; do not assume these advisories are resolved here.
- CI verifies code, and CD builds and uploads downloadable artifacts; neither workflow deploys or publishes a release. Live Gemini checks and browser automation are not part of CI.
- A registry-connected audit on 2026-12-27 found moderate `semver` and critical Vite advisories. A reviewed lockfile-only update resolved them to `semver@6.3.2` and `vite@7.3.8`; the follow-up `npm audit` reported zero vulnerabilities. The packages are development dependencies. See [Dependency security remediation](DEPENDENCY_SECURITY.md) for dependency paths, exposure analysis, and verification results.
- npm still warns that `esbuild@0.28.2` has an unapproved `postinstall` script (`node install.js`). `npm ci` blocks the unapproved script and completed successfully; type checking, tests, and the production build also passed with this warning. The script was not approved and the warning was not suppressed. No `allowScripts` policy change was made.
- The workflow references `actions/checkout@v7` and `actions/setup-node@v7`, which use the Node.js 24 action runtime. [Run 52129642209](https://github.com/isidorapopovic/beer-game-ai/actions/runs/52129642209) passed with these action versions. Earlier runs on v4 reported a Node.js 20 deprecation warning.

## Complete lifecycle and evidence status

1. Create a feature branch from an up-to-date `main` and make the change there.
2. Open a pull request targeting `main`. The PR trigger starts `ci.yml`.
3. CI runs `npm ci`, `npm run typecheck`, `npm test`, and `npm run build` in order. Any failure makes the `install` job check fail.
4. The **Protect main** ruleset requires a pull request and the `install` status check. A failed check blocks merging; a passing check clears that check's block. This exact behavior was tested with PR #2. It is a GitHub repository setting, not created by workflow code.
5. Merge only after review and passing required checks. The merge push to `main` starts `cd.yml`; the PR itself does not trigger production deployment.
6. The CD build validates the frontend and uploads matching-SHA frontend and backend artifacts, each retained for seven days.
7. Only after both uploads succeed does the deploy job ask Render to deploy `github.sha` and verify that Render reports that SHA live.
8. The deploy job then retries the public HTTPS page and readiness endpoint. A failure fails the job but does not perform an automatic rollback.
9. If production is unhealthy, inspect Render's deploy logs and use the documented manual Render rollback to an eligible prior successful deployment.

### What has actually been verified

| Item | Evidence and scope |
| --- | --- |
| Required `install` check blocks on failure and passes after correction | PR #2 failure [run 52118868628](https://github.com/isidorapopovic/beer-game-ai/actions/runs/52118868628) and pass [run 52118964951](https://github.com/isidorapopovic/beer-game-ai/actions/runs/52118964951). The temporary PR was closed without merging. The active `Protect main` ruleset was also re-read during this final review and currently requires strict `install` success. |
| CI commands including production build | [PR #1 run 52129642209](https://github.com/isidorapopovic/beer-game-ai/actions/runs/52129642209) passed the `install` job for the then-current workflow. |
| Artifact build, contents, SHA names, and seven-day retention | [CD run 52135156846](https://github.com/isidorapopovic/beer-game-ai/actions/runs/52135156846) and the downloaded artifact inspection above, for merge commit `1bc817d28661e8ed882ae401db755e37f4b2eea0`. This predates the Render deployment and public smoke-check steps. |
| Current local CI and package checks | In this final review, `npm ci`, `npm run typecheck`, `npm test` (501 passed, 0 failed), and `npm run build` succeeded. I reconstructed the selected delivery files in a temporary directory (21 backend files and 3 frontend files), started that package, and got HTTP 200 HTML plus `configured: true` from `/api/agent/status` using a dummy key. No Gemini call was made; the temporary directory was removed. |
| Current registry audit | `npm audit --json` completed against the registry and confirmed two advisories: moderate transitive `semver@6.3.1` and critical direct dev dependency `vite@7.3.7`; both report a compatible fix available. `npm explain` confirmed their dependency paths. No dependency changes were made on this branch. |
| Render deployment and public HTTPS smoke check | Configured in this branch, but not yet run. The branch has not been pushed and no production deploy was triggered. Provider secrets/settings and the public HTTPS URL were not verified in this review. |

Therefore, the local workflow/configuration and local smoke path are checked, while the newest GitHub required-check result and the new Render deployment/public HTTPS probe remain pending a push, PR run, and later reviewed merge to `main`.
