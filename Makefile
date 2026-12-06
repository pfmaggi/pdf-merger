IMAGE := localhost/pdf-merger-builder:node24
NM_VOL := pdf_merger_node_modules
STORE_VOL := pdf_merger_pnpm_store
PORT ?= 8080
TAILSCALE_SUDO ?= sudo

# Overridable so CI runners without rootless cgroup delegation can run without limits.
MEM_FLAGS ?= --memory=2g --memory-swap=2g --pids-limit=512
# Run as the host user explicitly: --userns=keep-id maps the host UID into the
# container, but the process would otherwise still run as the image's USER
# (node, 1000), which only matches hosts where your UID happens to be 1000.
HOST_UID := $(shell id -u)
HOST_GID := $(shell id -g)

PODMAN_COMMON := podman run --rm --pull=never --userns=keep-id --user $(HOST_UID):$(HOST_GID) \
	--cap-drop=ALL --security-opt=no-new-privileges \
	--read-only --tmpfs /tmp:rw,noexec,nosuid,nodev,size=512m \
	--env HOME=/tmp \
	--env npm_config_cache_dir=/tmp/.pnpm-cache \
	--env npm_config_state_dir=/tmp/.pnpm-state \
	$(MEM_FLAGS) \
	--workdir /app

PODMAN_NET_INSTALL ?= --network=slirp4netns:allow_host_loopback=false
PODMAN_DNS ?=
PODMAN_NET_OFFLINE := --network=none

# Keep .git read-only even when the project is mounted read-write (make lock):
# .git/config and .git/hooks can make the host run code on the next git command.
GIT_RO_MOUNT := $(if $(wildcard .git),-v "$(CURDIR)/.git:/app/.git:ro")

# Minimum age for packages resolved by `make deploy-lock` (mirrors pnpm's minimumReleaseAge).
DEPLOY_MIN_AGE_DAYS ?= 7

.PHONY: doctor image volume install lock deploy-lock typecheck test build test-verifier shell check-dist serve serve-tailnet clean clean-all

doctor:
	@set -eu; \
	rootless=$$(podman info --format '{{.Host.Security.Rootless}}'); \
	driver=$$(podman info --format '{{.Store.GraphDriverName}}'); \
	controllers=$$(cat /sys/fs/cgroup/cgroup.controllers); \
	echo "Rootless: $$rootless"; \
	echo "Storage driver: $$driver"; \
	echo "Cgroup controllers: $$controllers"; \
	if [ "$$rootless" != "true" ]; then \
		echo "ERROR: Podman is not running in rootless mode." >&2; exit 1; \
	fi; \
	if [ "$$driver" != "overlay" ]; then \
		echo "ERROR: Podman storage driver is '$$driver', expected 'overlay'." >&2; exit 1; \
	fi; \
	case " $$controllers " in *" memory "*) ;; *) echo "ERROR: cgroup v2 memory controller missing." >&2; exit 1;; esac; \
	case " $$controllers " in *" pids "*) ;; *) echo "ERROR: cgroup v2 pids controller missing." >&2; exit 1;; esac; \
	if id -nG | tr ' ' '\n' | grep -qx 'docker'; then \
		echo "WARN: current user is still in the 'docker' group (root-equivalent via docker.sock)." >&2; \
	fi; \
	if sudo -n true 2>/dev/null; then \
		echo "WARN: passwordless sudo appears enabled." >&2; \
	fi; \
	echo "OK: host prerequisites satisfied."

image:
	podman build $(PODMAN_NET_INSTALL) $(PODMAN_DNS) -f Containerfile -t $(IMAGE) .

volume:
	@podman volume exists $(NM_VOL) || podman volume create $(NM_VOL)
	@podman volume exists $(STORE_VOL) || podman volume create $(STORE_VOL)
	podman run --rm --pull=never -u 0:0 \
		-v $(NM_VOL):/app/node_modules:rw \
		-v $(STORE_VOL):/pnpm-store:rw \
		$(IMAGE) chown 0:0 /app/node_modules /pnpm-store

install:
	@mkdir -p node_modules
	$(PODMAN_COMMON) $(PODMAN_NET_INSTALL) $(PODMAN_DNS) \
		-v "$(CURDIR):/app:ro" \
		-v "$(NM_VOL):/app/node_modules:rw" \
		-v "$(STORE_VOL):/pnpm-store:rw" \
		--env npm_config_store_dir=/pnpm-store \
		$(IMAGE) pnpm install --frozen-lockfile

lock:
	@mkdir -p node_modules
	@set -eu; \
	before=$$(mktemp); \
	after=$$(mktemp); \
	trap 'rm -f "$$before" "$$after"' EXIT; \
	find . \( -path './.git' -o -path './node_modules' -o -path './dist' \) -prune -o \
		\( ! -path '.' ! -path './package.json' ! -path './pnpm-lock.yaml' \) \
		\( -type f -exec sha256sum {} + -o -printf '%p\t%y\t%l\n' \) | LC_ALL=C sort > "$$before"; \
	$(PODMAN_COMMON) $(PODMAN_NET_INSTALL) $(PODMAN_DNS) \
		-v "$(CURDIR):/app:rw" \
		$(GIT_RO_MOUNT) \
		-v "$(NM_VOL):/app/node_modules:rw" \
		-v "$(STORE_VOL):/pnpm-store:rw" \
		--env npm_config_store_dir=/pnpm-store \
		$(IMAGE) pnpm $(if $(ARGS),add $(ARGS),install); \
	find . \( -path './.git' -o -path './node_modules' -o -path './dist' \) -prune -o \
		\( ! -path '.' ! -path './package.json' ! -path './pnpm-lock.yaml' \) \
		\( -type f -exec sha256sum {} + -o -printf '%p\t%y\t%l\n' \) | LC_ALL=C sort > "$$after"; \
	if ! diff -u "$$before" "$$after"; then \
		echo "ERROR: make lock modified unexpected files outside package.json and pnpm-lock.yaml!" >&2; \
		exit 1; \
	fi

# Regenerate deploy/package-lock.json (wrangler for the CI deploy job) inside the
# container: npm resolves only versions older than DEPLOY_MIN_AGE_DAYS, runs no
# scripts, and only deploy/ is writable.
deploy-lock:
	@set -eu; \
	cutoff=$$(date -u -d "$(DEPLOY_MIN_AGE_DAYS) days ago" +%Y-%m-%dT%H:%M:%SZ); \
	before=$$(mktemp); \
	after=$$(mktemp); \
	trap 'rm -f "$$before" "$$after"' EXIT; \
	sha256sum deploy/package.json deploy/.npmrc > "$$before"; \
	echo "Resolving deploy dependencies published before $$cutoff"; \
	$(PODMAN_COMMON) $(PODMAN_NET_INSTALL) $(PODMAN_DNS) \
		-v "$(CURDIR)/deploy:/app:rw" \
		$(IMAGE) npm install --package-lock-only --ignore-scripts --no-audit --no-fund --before="$$cutoff"; \
	sha256sum deploy/package.json deploy/.npmrc > "$$after"; \
	if ! diff -u "$$before" "$$after"; then \
		echo "ERROR: make deploy-lock modified files other than deploy/package-lock.json!" >&2; \
		exit 1; \
	fi; \
	if [ -e deploy/node_modules ]; then \
		echo "ERROR: make deploy-lock unexpectedly created deploy/node_modules" >&2; \
		exit 1; \
	fi

typecheck:
	@mkdir -p node_modules
	$(PODMAN_COMMON) $(PODMAN_NET_OFFLINE) \
		-v "$(CURDIR):/app:ro" \
		-v "$(NM_VOL):/app/node_modules:ro" \
		$(IMAGE) pnpm run typecheck

test:
	@mkdir -p node_modules
	$(PODMAN_COMMON) $(PODMAN_NET_OFFLINE) \
		-v "$(CURDIR):/app:ro" \
		-v "$(NM_VOL):/app/node_modules:ro" \
		$(IMAGE) pnpm run test

build:
	@mkdir -p node_modules dist
	$(PODMAN_COMMON) $(PODMAN_NET_OFFLINE) \
		-v "$(CURDIR):/app:ro" \
		-v "$(NM_VOL):/app/node_modules:ro" \
		-v "$(CURDIR)/dist:/app/dist:rw" \
		$(IMAGE) pnpm run build

shell:
	@mkdir -p node_modules
	$(PODMAN_COMMON) -it $(PODMAN_NET_OFFLINE) \
		-v "$(CURDIR):/app:ro" \
		-v "$(NM_VOL):/app/node_modules:ro" \
		$(IMAGE) sh

test-verifier:
	@python3 -m unittest discover -s scripts -p 'test_*.py'

check-dist:
	@python3 scripts/verify-dist.py dist

serve: check-dist
	@echo "Serving dist/ at http://127.0.0.1:$(PORT)/"
	@exec python3 -m http.server "$(PORT)" --bind 127.0.0.1 --directory dist

serve-tailnet: check-dist
	@set -eu; \
	if ! command -v tailscale >/dev/null 2>&1; then \
		echo "ERROR: tailscale CLI not found." >&2; exit 1; \
	fi; \
	if [ -n "$(TAILSCALE_SUDO)" ]; then \
		$(TAILSCALE_SUDO) -v; \
	fi; \
	python3 -m http.server "$(PORT)" --bind 127.0.0.1 --directory dist & \
	pid=$$!; \
	trap 'kill "$$pid" 2>/dev/null || true; wait "$$pid" 2>/dev/null || true' EXIT INT TERM; \
	sleep 0.2; \
	if ! kill -0 "$$pid" 2>/dev/null; then \
		echo "ERROR: failed to bind local server on 127.0.0.1:$(PORT)." >&2; exit 1; \
	fi; \
	echo "Exposing http://127.0.0.1:$(PORT)/ to your tailnet (Ctrl+C to stop)..."; \
	$(TAILSCALE_SUDO) tailscale serve "http://127.0.0.1:$(PORT)"

clean:
	@mkdir -p dist
	@find dist -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +

clean-all: clean
	-podman volume rm -f $(NM_VOL) $(STORE_VOL)
	-podman rmi -f $(IMAGE)
