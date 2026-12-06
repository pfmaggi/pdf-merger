# PDF Merger

Client-side browser utility to interleave two single-sided Automatic Document Feeder (ADF) scans — **Front Pages** (`1, 3, 5, ...`) and **reversed Back Pages** (`6, 4, 2, ...`) — into a single properly ordered duplex PDF.

- **Try it live:** [pdf-merger.pietromaggi.com](https://pdf-merger.pietromaggi.com/)
- **Project page:** [pietromaggi.com/projects/pdf-merger](https://pietromaggi.com/projects/pdf-merger/)

## Features

- **100% client-side**: Built with TypeScript, Vite, Tailwind CSS v4, and [`pdf-lib`](https://pdf-lib.js.org/). Files never leave your browser and no external CDN assets are loaded at runtime.
- **Responsive UI**: PDF parsing and interleaving run in a dedicated Web Worker with progress reporting.
- **Duplex validation**: Enforces a 25 MB per-file limit and validates page counts (`front === back` or `front === back + 1`, both `>= 1`) before merging.
- **Accessible & strict CSP**: Semantic form controls, keyboard focus management, ARIA live regions, and a strict Content Security Policy (`connect-src 'none'`).

## Local Development

If you already have **Node.js 24+** and **`pnpm`** installed on macOS, Linux, or Windows:

```bash
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run test
pnpm run build
pnpm exec vite preview
```

> Note: `.npmrc` sets `ignore-scripts=true` and `pnpm-workspace.yaml` enforces a 7-day release cooldown (`minimumReleaseAge: 10080`) with an empty build-script allowlist.

## Hardened / Offline Container Build (Rootless Podman)

On Linux hosts, you can run every build, typecheck, and test inside a locked-down **rootless Podman** container so neither Node/`pnpm` nor third-party `node_modules` ever touch the host filesystem.

### Host Prerequisites (Linux)

- **Rootless Podman** with the `overlay` storage driver (`podman info --format '{{.Host.Security.Rootless}} {{.Store.GraphDriverName}}'` -> `true overlay`) and `slirp4netns`
- **cgroup v2 `memory` and `pids` controllers** enabled (`/sys/fs/cgroup/cgroup.controllers`)
- **`make`** and **`python3`** (used only for `dist/` validation and the local static preview server)

### Quickstart

```bash
make doctor   # Verify rootless Podman, overlay driver, and cgroup controllers
make image    # Build the digest-pinned node:24-alpine + SHA-512 verified pnpm image
make volume   # Initialize Podman volumes for node_modules and the pnpm store
make install  # Install locked dependencies into the Podman volume
make typecheck
make test     # Run unit tests offline (node --test)
make build    # Build production assets into dist/ offline
make serve    # Verify dist/ invariants and serve on http://127.0.0.1:8080/
```

### Make Targets

| Target | Purpose | Network |
| :--- | :--- | :--- |
| `make doctor` | Check rootless Podman, `overlay`, cgroup controllers, and host warnings | Host only |
| `make image` | Build `localhost/pdf-merger-builder:node24` from `Containerfile` | Image build |
| `make volume` | Create and initialize `pdf_merger_node_modules` and `pdf_merger_pnpm_store` | None |
| `make install` | Run `pnpm install --frozen-lockfile` (`/app` read-only) | Install only (`allow_host_loopback=false`) |
| `make lock` | Update `pnpm-lock.yaml` (pass `ARGS="pkg"` to add a package) and verify no other project files changed (`.git/` stays read-only) | Install only (`allow_host_loopback=false`) |
| `make deploy-lock` | Regenerate `deploy/package-lock.json` (wrangler for the CI deploy job) with npm, resolving only versions older than 7 days | Install only (`allow_host_loopback=false`) |
| `make typecheck` | Run `tsc --noEmit` inside container (`/app` and `node_modules` read-only) | `--network=none` |
| `make test` | Run `node --test src/*.test.ts` inside container (`/app` and `node_modules` read-only) | `--network=none` |
| `make build` | Run `vite build` to populate `dist/` (`/app` and `node_modules` read-only, `dist/` writable) | `--network=none` |
| `make test-verifier` | Run the unit tests for `scripts/verify-dist.py` | Host only |
| `make check-dist` | Run `scripts/verify-dist.py dist` (symlinks, `_headers` and CSP match the committed `public/_headers`, no inline JS/styles, link allowlist) | Host only |
| `make serve` | Validate `dist/` and serve at `http://127.0.0.1:$(PORT)/` | Host loopback (`127.0.0.1`) |
| `make serve-tailnet` | Validate `dist/` and expose `http://127.0.0.1:$(PORT)/` over TLS via `tailscale serve` | Tailnet only |
| `make shell` | Open an interactive offline shell (`/app` and `node_modules` read-only) | `--network=none` |
| `make clean` | Clear generated files inside `dist/` | Host only |
| `make clean-all` | Run `clean`, remove Podman volumes, and remove the builder image | Host only |

## Security Model

- **Zero host Node/npm (container workflow)**: Dependencies live inside a Podman named volume (`pdf_merger_node_modules`); host `node_modules/` remains an empty mount point.
- **Offline code execution**: `typecheck`, `test`, and `build` run with `--network=none`, `--read-only` rootfs, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--userns=keep-id`, `--memory=2g --pids-limit=512`, read-only source (`/app:ro`), and read-only dependencies (`/app/node_modules:ro`).
- **Supply-chain controls**: `pnpm` is pinned by exact version + SHA-512, lifecycle scripts are disabled (`ignore-scripts=true`, `onlyBuiltDependencies: []`), newly published packages under 7 days old are rejected (`minimumReleaseAge: 10080`), Dependabot enforces a matching 7-day cooldown, and OSV-Scanner checks dependencies on PRs, pushes, and weekly schedules.
- **Browser & `dist/` verification**: Self-hosted bundle (no CDNs, no inline scripts/styles), strict CSP in both `<meta>` (`connect-src 'none'`) and `public/_headers` (`frame-ancestors 'none'`, HSTS, COOP/CORP), plus `scripts/verify-dist.py` checking every build for non-regular files, inline code, and external URLs outside an explicit `<a>` allowlist. The expected `_headers` and CSP come from the committed source tree, never from the build output, so a compromised build step can't weaken them unnoticed.
- **Same hardened build in CI**: CI runs the same `make` targets in rootless Podman, so the deployed `dist/` is built offline from a read-only checkout.

## Deployment (CI/CD)

Pushes to `main` (and manual `workflow_dispatch` runs) trigger [ci-deploy.yml](.github/workflows/ci-deploy.yml):

1. **`build-and-test`** (`permissions: { contents: read }`, zero secrets) runs `make image`, `make install`, `make typecheck test build`, `make test-verifier`, and `make check-dist` in rootless Podman: dependencies install with scripts disabled into a container volume, and typecheck/test/build run with `--network=none` against a read-only checkout. It then uploads the `pdf-merger-dist` artifact.
2. **`deploy`** (`needs: build-and-test`, `permissions: { contents: read }`) runs no build tooling. It sparse-checks out only `deploy/` (package manifest and lockfile), `public/_headers`, and `scripts/verify-dist.py`, re-verifies the downloaded `dist/` against the committed headers and CSP, installs a lockfile-pinned `wrangler` with `npm ci --ignore-scripts`, generates a `wrangler.jsonc` with `workers_dev: false` and `preview_urls: false`, and deploys `dist/` to Cloudflare Workers Static Assets. It uses GitHub Environment `production` (`CLOUDFLARE_WORKER_NAME` variable + `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets), and the secrets are only exposed to the final deploy step.

## License

[MIT](LICENSE)
