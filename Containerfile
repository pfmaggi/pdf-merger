FROM docker.io/library/node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5

ARG PNPM_VERSION=10.34.9
ARG PNPM_SHA512=f49b5a8ea0fdedb44bb3c0c1d6575092a53c2950d95b7ad15df11f17974877a2de3a01c07e934e9b28ce716e51c09a94962c7306d09be2e1e4b18a8c8762fd32

RUN set -eu; \
    wget -qO /tmp/pnpm.tgz "https://registry.npmjs.org/pnpm/-/pnpm-${PNPM_VERSION}.tgz"; \
    echo "${PNPM_SHA512}  /tmp/pnpm.tgz" | sha512sum -c -; \
    mkdir -p /opt/pnpm /pnpm-store /app/node_modules /app/dist; \
    tar -xzf /tmp/pnpm.tgz -C /opt/pnpm --strip-components=1; \
    rm -f /tmp/pnpm.tgz; \
    test -f /opt/pnpm/bin/pnpm.cjs; \
    chmod 755 /opt/pnpm/bin/pnpm.cjs; \
    ln -sf /opt/pnpm/bin/pnpm.cjs /usr/local/bin/pnpm; \
    chown 1000:1000 /app /app/node_modules /app/dist /pnpm-store; \
    pnpm --version

USER node
WORKDIR /app
