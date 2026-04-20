# `secure-npmrc`

This project demonstrates a hardened npm setup via the repository `.npmrc` and includes scripts to verify that each configured protection actually works.

## Available npm scripts

### `npm run build`

Runs the TypeScript compiler (`tsc`) and builds the project from `src/` into the configured output directory.

### `npm run verify:npmrc`

Runs `scripts/verify-npmrc.mjs`, an end-to-end verification suite for the `.npmrc` hardening rules.

### `npm run verify:npmrc:<name>`

Runs a single verification from `scripts/verify-npmrc.mjs`.

Available per-check scripts:

- `npm run verify:npmrc:ignore-scripts`
- `npm run verify:npmrc:allow-git`
- `npm run verify:npmrc:min-release-age`
- `npm run verify:npmrc:save-exact`
- `npm run verify:npmrc:engine-strict`
- `npm run verify:npmrc:strict-ssl`
- `npm run verify:npmrc:always-auth`

The verifier creates temporary fixture projects and executes targeted npm commands to prove that each option is enforced:

- `ignore-scripts=true`: confirms lifecycle scripts such as `postinstall` do not run
- `allow-git=none`: confirms git-based dependencies are rejected
- `min-release-age=3`: confirms very recent package versions are blocked
- `save-exact=true`: confirms installed dependencies are written with exact versions
- `engine-strict=true`: confirms packages with incompatible engine requirements are rejected
- `strict-ssl=true`: confirms invalid TLS certificates are refused
- `always-auth=true`: confirms credentials are sent for metadata requests

## Verification script details

The verification script is intentionally self-contained:

- it copies the repository `.npmrc` into temporary test projects
- it uses local fixture packages where possible to avoid unnecessary external dependencies
- it uses live registry/network checks only for options that must be validated against a registry or TLS endpoint
- it cleans up all temporary directories after each check

## Typical usage

```bash
npm run verify:npmrc
npm run verify:npmrc:save-exact
```

Use this after changing `.npmrc`, upgrading npm, or adjusting the verification logic.
