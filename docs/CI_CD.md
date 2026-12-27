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

The active repository ruleset named **Protect main** applies to the default branch. It requires pull requests and has a strict required status check named **`install`**. This name is the job identifier in the workflow above. The ruleset also prevents branch deletion and non-fast-forward updates. It currently requires zero approving reviews; the pull request requirement does not itself require an approval.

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

The separate workflow is [`.github/workflows/cd.yml`](../.github/workflows/cd.yml). It prepares downloadable build artifacts; it does not deploy the app.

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

The frontend upload paths share `dist/` as their common root, so its expected archive layout is `index.html` plus `assets/` at the top level. The backend archive is expected to contain `server/`, `src/`, and `package.json` at its top level. To reconstruct an application after downloading matching SHA artifacts, make an application directory, create `dist/`, and extract the frontend archive contents there. Extract the backend archive at the application root, so `dist/`, `server/`, `src/`, and `package.json` are siblings. Run `node server/secureApp.mjs` with Node.js 24 and provide `GEMINI_API_KEY` through the runtime environment if AI requests are needed. The server currently binds to `127.0.0.1:3001`; a hosting setup will need to account for that. The workflow does not configure a host, publish an image, or deploy either artifact. See the official [upload-artifact path documentation](https://github.com/actions/upload-artifact#upload-using-multiple-paths-and-exclusions) for how paths are laid out in the downloaded archive.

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

On 2026-12-27, `npm ci` completed locally with Node.js `v24.21.0` and npm `11.19.0`, then `npm run build` passed. The install reported the two dependency advisories and the unapproved `esbuild` install script described below. Vite generated `dist/index.html`, one JavaScript asset, and one CSS asset. A local packaging simulation using the workflow's file selections produced three frontend files and 21 backend files. The selected backend modules had no missing relative imports. The uploaded artifacts were later downloaded and verified separately above. The install advisories remain unresolved.

### Delivery versus deployment

Continuous Delivery in this repository means building and retaining downloadable artifacts that are ready for a later release. Continuous Deployment would automatically publish or install the application into a live environment after successful checks. No deployment target, credentials, publish step, or automatic release is configured here.

## Secrets and external services

The CI workflow does not reference GitHub Actions secrets or load `.env`. Its automated tests use mocks and do not require a real Gemini API key, paid API calls, or external provider services. Live smoke checks are not part of `npm test` or this workflow.

## Known limitations and dependency advisories

- CI verifies code, and CD builds and uploads downloadable artifacts; neither workflow deploys or publishes a release. Live Gemini checks and browser automation are not part of CI.
- A registry-connected `npm audit --json` on 2026-12-27 found two advisories in development dependencies:
  - **Moderate — `semver@6.3.1` ReDoS** (`GHSA-rfgr-cjwv-66j6`). The dependency path is `@vitejs/plugin-react` → `@babel/core` / `@babel/helper-compilation-targets` → `semver`. The advisory concerns CPU use when crafted, long version-range strings are passed to range-parsing APIs. The project does not directly import `semver`; this is build tooling, so the likely exposure is local development or builds if untrusted ranges reach the parser. The advisory lists `semver@6.3.2` as fixed for the 6.x line. The declared transitive range allows that version, but the lockfile currently pins 6.3.1.
  - **Critical — `vite@7.3.7` network-exposed dev-server RCE** (`GHSA-p4f5-76q4-ffq7`). Vite is a direct development dependency and is used by `npm run dev`, `npm run build`, and local smoke tooling. The advisory says an attacker must be able to reach a Vite dev server that has explicitly been exposed to the network. This repository's Vite config does not set `server.host`; the Vite smoke server binds to `127.0.0.1`. Avoid exposing the dev server until patched. The advisory lists `vite@7.3.8` as fixed for the 7.x line. `package.json` permits that patch, but the lockfile currently pins 7.3.7.
- The same install reported that `esbuild@0.28.2` has an unapproved `postinstall` script (`node install.js`) under npm's `allowScripts` policy. npm skips unapproved dependency install scripts by default. The installed esbuild executable ran successfully and reported version 0.28.2, but this check does not establish that skipping the script is safe in every clean environment. Review and explicitly approve only after checking the package's script and clean-install behavior. No approval policy or dependencies have been changed as part of this CI work.
- The workflow references `actions/checkout@v7` and `actions/setup-node@v7`, which use the Node.js 24 action runtime. [Run 52129642209](https://github.com/isidorapopovic/beer-game-ai/actions/runs/52129642209) passed with these action versions. Earlier runs on v4 reported a Node.js 20 deprecation warning.
