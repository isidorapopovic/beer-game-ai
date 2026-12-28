# Dependency security remediation

**Reviewed:** 2026-12-27
**Branch:** `feature/dependency-security`
**Node.js:** `v24.21.0`
**npm:** `11.19.0`

## Summary

A registry-connected `npm audit` initially reported two development dependency advisories: a moderate ReDoS in `semver` and a critical remote code execution issue in Vite when its development server is exposed to a network. Both fixes fit the existing dependency ranges. The lockfile now resolves `semver@6.3.2` and `vite@7.3.8`; a follow-up audit reported zero vulnerabilities.

No application source, tests, workflows, or runtime dependency declarations were changed.

## Findings and remediation

| Package | Before | Dependency relationship and path | Finding and application exposure | Remediation |
| --- | --- | --- | --- | --- |
| `semver` | `6.3.1`, transitive development dependency | `@vitejs/plugin-react` -> `@babel/core` and `@babel/helper-compilation-targets` -> `semver` | **Moderate**, ReDoS in version-range parsing. A crafted long range can consume excessive CPU when passed to a range-parsing API. The app source does not import `semver`; this package is in the Babel build-tool graph. No public application request path to the vulnerable parser was identified. | `6.3.2`, within the transitive `^6.3.1` ranges. [Advisory](https://github.com/npm/node-semver/security/advisories/GHSA-rfgr-cjwv-66j6) |
| `vite` | `7.3.7`, direct development dependency | Root project -> `vite`; `@vitejs/plugin-react` accepts Vite 7 as a peer | **Critical**, remote code execution through a specially crafted request when the vulnerable Vite development server is explicitly exposed to the network. The project does not set `server.host`; Vite 7 defaults to `localhost`. The production workflow serves built static assets and runs the separate Node backend, not the Vite development server. | `7.3.8`, within the existing `^7.3.7` range. It supports Node 24 and remains in the React plugin's accepted Vite peer range. [Advisory](https://github.com/vitejs/vite/security/advisories/GHSA-p4f5-76q4-ffq7) |

Both packages are development dependencies in the lockfile. They are used on developer and CI build machines, but are not included in the production frontend or backend artifacts. The Vite issue remains relevant if someone starts the development server with `--host` or configures it to listen on public interfaces; do not expose that server publicly.

## Files changed

Only `package-lock.json` changed for dependency resolution:

- `semver`: `6.3.1` -> `6.3.2`, with the registry URL and integrity hash updated.
- `vite`: `7.3.7` -> `7.3.8`, with the registry URL and integrity hash updated.

`package.json` remains unchanged because its existing semver ranges allow both patched versions. No other transitive package versions changed. React, TypeScript, `@vitejs/plugin-react`, `esbuild`, backend source, and the npm scripts are unchanged.

## Verification

The following checks were run locally on Node.js `v24.21.0` and npm `11.19.0` after the lockfile update:

| Command | Result |
| --- | --- |
| `npm ci` | Passed; npm reported zero vulnerabilities. It printed the existing unapproved esbuild install-script warning described below. |
| `npm audit` | Passed; zero vulnerabilities. |
| `npm run typecheck` | Passed. |
| `npm test` | Passed; 500 tests, zero failures. |
| `npm run build` | Passed with Vite `7.3.8`; generated `dist/index.html`, one CSS asset, and one JavaScript asset. |
| `git diff --check` | Passed. |

The pull request's required GitHub Actions `install` status check also passed. [CI run 52139710171](https://github.com/isidorapopovic/beer-game-ai/actions/runs/52139710171) completed successfully on the dependency-remediation commit. The run used the existing CI workflow and passed dependency installation, type checking, automated tests, and the production build.

The CI workflow still uses Node.js 24, `npm ci`, type checking, tests, and the production build. The CD workflow still uses Node.js 24, `npm ci`, the production build, output validation, and artifact packaging. The build generated the expected `dist/index.html` and `dist/assets/` files. Backend packaging files and runtime requirements did not change because only two development dependency resolutions changed.

## esbuild install-script warning

`esbuild@0.28.2` is a transitive development dependency of Vite. Its package declares `postinstall: node install.js`, and `npm install-scripts ls` reports that the script is not covered by the current `allowScripts` policy. npm blocks the unapproved script and prints a warning. This is separate from the advisories above and is not an `npm audit` vulnerability.

The esbuild maintainer describes the script as checking the platform binary and optimizing the CLI shim. The platform-specific esbuild binary is normally supplied by an optional dependency; skipping the script can leave an extra JavaScript shim process in the CLI path. The clean install, all tests, and production build passed while npm kept the script unapproved. The script was not approved and the warning was not suppressed. [Maintainer explanation](https://github.com/evanw/esbuild/issues/4288); [npm install-script policy](https://docs.npmjs.com/cli/commands/npm-install-scripts/).

## Remaining risks and recommendation

- The two findings no longer appear in `npm audit` for the updated lockfile. This does not guarantee that future package releases or newly published advisories will be vulnerability-free; continue running the audit in dependency review.
- The esbuild install-script warning remains. Keep it blocked unless a clean install or build demonstrates a need to approve it; do not enable all dependency install scripts broadly.
- Keep the Vite development server restricted to localhost. Public production traffic should use the built frontend and the production Node server.
- Local checks and the required GitHub Actions `install` status check passed for the reviewed PR commit. The check must remain green on the latest commit before integration.

This remediation changes no declared dependency ranges and introduces no intentional major-version changes. The lockfile update is limited to the two advisory fixes.
