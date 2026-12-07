# The Host Runtime with VICE, c1541 and petcat, as a headless service.
#
#   docker build -f docker/vice-host/Dockerfile \
#     --build-arg SERVICE_VERSION=2.1.0 --build-arg VCS_REF=$(git rev-parse HEAD) -t vice-host .
#
# VICE is built from the VICE-Team/svn-mirror branch "clean" at VICE_REVISION,
# which must be r45971 or later (the fix for VICE bug #2202).

ARG NODE_VERSION=22
ARG VICE_REVISION=46290

FROM node:${NODE_VERSION}-bookworm-slim AS vice
ARG VICE_REVISION
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential git ca-certificates autoconf automake pkg-config bison flex texinfo xa65 dos2unix file zlib1g-dev libpng-dev libcurl4-openssl-dev libevdev-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
# The mirror commit that carries "git-svn-id: ...@<revision>" gives the SVN revision to VICE.
RUN git clone --filter=blob:none --no-checkout --sparse --branch clean https://github.com/VICE-Team/svn-mirror.git .
RUN commit="$(git log --format=%H --grep="git-svn-id: .*@${VICE_REVISION} " -1)" \
    && test -n "$commit" \
    && git sparse-checkout set vice && git checkout "$commit" \
    && cd vice && ./autogen.sh \
    && mkdir /build && cd /build \
    && /src/vice/configure --prefix=/opt/vice --enable-headlessui --disable-html-docs --without-pulse --without-alsa SVN_REVISION_OVERRIDE="${VICE_REVISION}" \
    && make -j"$(nproc)" && make install

FROM node:${NODE_VERSION}-bookworm-slim
ARG SERVICE_VERSION=0.0.0-development
ARG VICE_REVISION
ARG VCS_REF=unknown
ARG PROTOCOL_VERSION=5
LABEL org.opencontainers.image.title="vice-host" \
      org.opencontainers.image.description="c64-re-tools Host Runtime with headless VICE" \
      org.opencontainers.image.source="https://github.com/henols/c64-re-tools" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${SERVICE_VERSION}" \
      org.opencontainers.image.revision="${VCS_REF}" \
      se.henols.vice.service.version="${SERVICE_VERSION}" \
      se.henols.vice.protocol.version="${PROTOCOL_VERSION}" \
      se.henols.vice.revision="${VICE_REVISION}"
RUN apt-get update && apt-get install -y --no-install-recommends libcurl4 libpng16-16 libevdev2 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=vice /opt/vice /opt/vice
ENV PATH=/opt/vice/bin:$PATH
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml* ./
RUN corepack enable && pnpm install --prod --frozen-lockfile --ignore-scripts
COPY src ./src
COPY tsconfig.json ./
# A release or sha build gets its version here; the repository keeps 0.0.0-development.
RUN node -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync("package.json"));p.version=process.argv[1];fs.writeFileSync("package.json",JSON.stringify(p,null,2))' "${SERVICE_VERSION}"
# uid 10001, no login. The host writes only to /tmp (VICE configuration and logs), so a read-only root file system works with --tmpfs /tmp.
RUN useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin vice
USER 10001
ENV HOME=/tmp
EXPOSE 6464
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "/app/src/host/main.ts", "--healthcheck"]
ENTRYPOINT ["node", "/app/src/host/main.ts"]
CMD ["--port", "6464"]
