# Contributing to DownDraft

Thanks for contributing. DownDraft is early-stage and moves quickly; small, focused pull requests are the easiest to review and land.

## Set up the repository

See [`development.md`](./development.md) for the complete setup. The short version:

```bash
git clone https://github.com/knackstedt/downdraft.git
cd downdraft
bun install
```

The install step downloads prebuilt native libraries. You only need a Rust toolchain when changing native crates or when no artifact exists for your platform.

## Verify before opening a PR

Run the checks relevant to your change:

```bash
bun run test       # unit/integration suite with the required runner flags
bun run tsc        # TypeScript checks for engine and fixtures
bun run lint       # oxlint
cargo check --manifest-path packages/platform-native/native-rs/Cargo.toml
```

For runtime or packaging changes, also run the smoke fixture:

```bash
bun run draft:test -- --renderer=cpu
```

Documentation changes should build the docs site:

```bash
cd docs/site
bun install
bun run build
```

Do not substitute plain `bun test` for `bun run test`; the package script supplies isolation and module-resolution flags required by several suites.

## Conventions

- **Tri-runtime runtime code** — engine and app runtime code must work under Bun, Node+tsx, and Deno. Do not use `Bun.*`, `bun:ffi`, or `bun:test` in runtime paths; use the runtime and FFI abstractions in `packages/platform-native`.
- **Native ABI** — Rust cdylibs export versioned ABI symbols. Bump the Rust constant and its TypeScript twin together for incompatible FFI changes.
- **Generated exports** — after adding or removing an engine library/module export directory, run `node scripts/gen-engine-exports.mjs`.
- **Versioning** — the root `package.json` is the version source of truth. Use `bun run bump:version` and then `bun install` so every package and `bun.lock` stay synchronized.
- **Hot-loop iteration** — the custom `downdraft/no-for-of` lint rule keeps iterator allocation out of render/simulation hot paths. Use indexed loops or the narrow exceptions documented in `AGENTS.md`.
- **Commit style** — the repository uses conventional, concise commit subjects (`fix(webui): …`, `test: …`, `chore: …`).

`AGENTS.md` contains the detailed architecture invariants and automation rules. Read the sections relevant to your change before modifying runtime, packaging, GPU, UI, or module-system code.

## Documentation

User-facing behavior changes should update the docs in `docs/site/src/content/docs/` and, when adding a page, the sidebar in `docs/site/astro.config.mjs`. Keep the README concise; detailed task documentation belongs on the docs site.

## Reporting security issues

Do **not** open public issues for security reports. Use the private process in [`SECURITY.md`](./SECURITY.md).
