# Continuous Integration (CI)

Continuous Integration means automatically checking code changes so problems can be found before they are merged. This project’s GitHub Actions workflow installs the locked dependencies, checks TypeScript, and runs the automated tests. It reports whether those checks passed on the pull request.

## When CI runs

The workflow runs when a pull request targets the `main` branch. It uses an Ubuntu runner and Node.js 24, which is the project’s documented runtime.

If new commits are pushed to the same pull request while a run is still active, GitHub cancels the older run. Each job has a 15-minute time limit.

## What each step does

The workflow in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs these steps in order:

1. **Check out repository** — gets the pull request’s code onto the runner.
2. **Set up Node.js** — installs Node.js 24 and enables npm’s built-in dependency download cache. The cache is keyed from `package-lock.json`.
3. **Install dependencies (`npm ci`)** — installs the exact versions recorded in the lockfile.
4. **Type check (`npm run typecheck`)** — checks the project’s TypeScript without creating a production build.
5. **Automated tests (`npm test`)** — runs the Node.js test suite, including security tests. Provider calls in these tests use mocks; they do not need a real Gemini API key.

The workflow has read-only repository contents permission, which is enough for checkout. It does not receive an API key or other project secrets.

## Run the checks locally

From the repository root, use Node.js 24 and run:

```sh
npm ci
npm run typecheck
npm test
```

On Windows PowerShell, use `npm.cmd` if the PowerShell execution policy blocks the `npm` script:

```powershell
npm.cmd ci
npm.cmd run typecheck
npm.cmd test
```

The test suite includes the security tests and uses mock Gemini responses, so it does not make paid provider calls. To run only the focused security files locally, you can also use `npm run test:security`.

## Inspect a failed run

1. Open the repository on GitHub and select **Actions**.
2. Select the failed **CI** run associated with your pull request.
3. Open the `install` job and expand the step marked with a red failure icon.
4. Read the error near the end of that step’s log. For a test failure, the log identifies the failing test and its assertion. For a type-check failure, it shows the TypeScript diagnostic.
5. Fix the issue locally, rerun the relevant command, push the change, and check the new run on the pull request.

A failed step makes the job fail. GitHub shows the failed status on the pull request; repositories that require this status in branch protection will block merging until it passes.

## Secrets

The CI workflow does not reference GitHub Actions secrets and does not load `.env`. Automated tests inject test-only mock credentials and fake provider responses. Never put a real Gemini key in the workflow file or source code. For local AI use, keep the key in the ignored `.env` file and use the server-side `GEMINI_API_KEY` setting described in [`.env.example`](../.env.example).

## Not implemented yet

This workflow does not build or publish the application, deploy it, create releases, or run live Gemini checks. It also does not run browser automation. Those steps would need to be designed and configured separately.
