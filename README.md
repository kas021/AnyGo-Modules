# AniGo Modules

The signed module repository for AniGo (iOS and Android). Add it in AniGo with:

`https://github.com/kas021/AnyGo-Modules`

AniGo turns that into `https://raw.githubusercontent.com/kas021/AnyGo-Modules/main/repository.json`,
pins the repository's public key the first time, and from then on only accepts an index and
packages signed by the same key.

This repository is separate from `kas021/Synthetiq-Modules` (Synthetiq Player). Nothing here is
published there, and nothing there affects this one.

## What is here

| Path | What it is |
| --- | --- |
| `catalogue.json` | The source of truth: which package each module points at, its changelog and presentation. |
| `modules/*.zip` | The module packages. Served to devices as raw files from `main`, so they are **immutable** once pushed. |
| `repository.json`, `SHA256SUMS` | Generated and committed by CI (`[skip ci]`). Never edit or sign them by hand. |
| `assets/module-icons/` | Icons referenced by `presentation.iconUrl`. |
| `scripts/build_repository.mjs` | Validates the catalogue and writes the signed index. |
| `scripts/anigo_verifier.mjs` | A Node replica of the iOS and Android verifiers; `node scripts/anigo_verifier.mjs` checks a `repository.json`. |
| `scripts/*.test.mjs` | Tests run by CI on every push. |
| `scripts/verify_public_packages.mjs` | CI check that every `packageUrl` serves the signed bytes anonymously. |
| `sources/flux/` | Synthetiq Flux: the script (`SynthetiqFlux.js`), the fetch-bridge replica used by its tests, the packaging script, and offline mock tests. |

Modules listed: Synthetiq Anime (`synthetiq-anime-v1`) and Synthetiq Flux (`synthetiq-anime-direct`).
Every entry carries `compatibility: {"anigo": 1}`; AniGo hides listings without it.

## Releasing a Flux update

1. Work on a branch. Edit `sources/flux/SynthetiqFlux.js`, and add or update offline tests in
   `sources/flux/tests/` (run them with `node sources/flux/tests/<test>.js`; add new ones to the
   workflow's "Test Flux" step).
2. Package it (this writes `modules/Synthetiq-Flux-<version>.zip` and updates the Flux entry in
   `catalogue.json`: file, version and a new first changelog line):

   ```sh
   python3 sources/flux/package.py 1.0.3-beta.15 --note "1.0.3-beta.15: What changed, in plain words."
   ```

   The new manifest is the previous one with only the version changed, so the `anigo` block is kept.
   Use a version that sorts higher than the current one: CI refuses downgrades.
3. Run the checks locally:

   ```sh
   node --test scripts/*.test.mjs
   node sources/flux/tests/mock-test-beta14.js
   ```

4. Merge to `main` and push. CI tests, signs, checks the new package is downloadable, and commits
   the signed `repository.json`. AniGo offers the update the next time it checks the repository.

## Releasing any other module update

1. Put the new package in `modules/` under a new file name (never overwrite an existing zip).
   Its `module.json` must have an `anigo` block, and its id/version must match the catalogue entry.
2. In `catalogue.json`, point the entry's `file` and `version` at it and prepend a changelog line.
3. Run `node --test scripts/*.test.mjs`, then push to `main`.

To add a new module, add a catalogue entry with `file`, `moduleId`, `version`, `name`,
`compatibility: {"anigo": 1}`, `presentation` and `changelog`. Identity fields (`moduleFamilyId`,
`moduleIdentity`, `moduleIdentityNumber`) are optional; when present they are checked against the
package's own `module.json`.

## Rules CI enforces

- A pushed package under `modules/` is never modified; a package may be deleted only once the
  catalogue no longer lists it.
- Module versions never go down, and a version's bytes never change.
- `publishedAtMs` only moves forward (AniGo refuses an index older than one it has seen). An unchanged
  catalogue leaves `repository.json` as it is.
- No bundle and no default modules: AniGo uses neither.

## Signing key

CI signs with the repository secret `MODULE_REPOSITORY_SIGNING_JWK`: a private P-256 EC key as a
JWK (`{"kty":"EC","crv":"P-256","x":"…","y":"…","d":"…"}`). Only its public half is published.
AniGo pins the key on first use, so replacing it means every user has to remove and re-add the
repository. Keep an offline backup of the key; never commit it.
