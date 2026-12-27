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

After the production build step was added, [GitHub Actions run 52119983461](https://github.com/isidorapopovic/beer-game-ai/actions/runs/52119983461) completed successfully on PR #1. The run shows the `install` job passing dependency installation, type checking, automated tests, and **Build production assets**. This confirms the updated workflow, including `npm run build`, passed in GitHub Actions.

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

## Secrets and external services

The CI workflow does not reference GitHub Actions secrets or load `.env`. Its automated tests use mocks and do not require a real Gemini API key, paid API calls, or external provider services. Live smoke checks are not part of `npm test` or this workflow.

## Known limitations and dependency advisories

- CI verifies code but does not deploy, publish releases, or run live Gemini checks or browser automation.
- A registry-connected `npm audit --json` on 2026-12-27 found two advisories in development dependencies:
  - **Moderate — `semver@6.3.1` ReDoS** (`GHSA-rfgr-cjwv-66j6`). The dependency path is `@vitejs/plugin-react` → `@babel/core` / `@babel/helper-compilation-targets` → `semver`. The advisory concerns CPU use when crafted, long version-range strings are passed to range-parsing APIs. The project does not directly import `semver`; this is build tooling, so the likely exposure is local development or builds if untrusted ranges reach the parser. The advisory lists `semver@6.3.2` as fixed for the 6.x line. The declared transitive range allows that version, but the lockfile currently pins 6.3.1.
  - **Critical — `vite@7.3.7` network-exposed dev-server RCE** (`GHSA-p4f5-76q4-ffq7`). Vite is a direct development dependency and is used by `npm run dev`, `npm run build`, and local smoke tooling. The advisory says an attacker must be able to reach a Vite dev server that has explicitly been exposed to the network. This repository's Vite config does not set `server.host`; the Vite smoke server binds to `127.0.0.1`. Avoid exposing the dev server until patched. The advisory lists `vite@7.3.8` as fixed for the 7.x line. `package.json` permits that patch, but the lockfile currently pins 7.3.7.
- The same install reported that `esbuild@0.28.2` has an unapproved `postinstall` script (`node install.js`) under npm's `allowScripts` policy. npm skips unapproved dependency install scripts by default. The installed esbuild executable ran successfully and reported version 0.28.2, but this check does not establish that skipping the script is safe in every clean environment. Review and explicitly approve only after checking the package's script and clean-install behavior. No approval policy or dependencies have been changed as part of this CI work.
- The workflow now references `actions/checkout@v7` and `actions/setup-node@v7`, which use the Node.js 24 action runtime. The latest recorded run, [52119983461](https://github.com/isidorapopovic/beer-game-ai/actions/runs/52119983461), predates these local action-version edits. A new GitHub Actions run is needed to verify the updated action references and confirm whether the earlier Node.js 20 deprecation warning is gone.
