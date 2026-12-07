# Host Runtime service: headless VICE (SVN r45971 or later), c1541, petcat and the Host Runtime.
# Build:  docker build -f container/Dockerfile -t c64-host --build-arg C64RT_VERSION=latest .
# Run:    docker run --rm -p 6464:6464 -e C64RT_HOST_TOKEN=<token> c64-host
# The host refuses to start on a non-loopback address without a token.

FROM node:24-bookworm AS vice
ARG VICE_SVN_REVISION=46290
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential autoconf automake libtool pkg-config subversion ca-certificates \
      xa65 flex bison dos2unix texinfo \
 && rm -rf /var/lib/apt/lists/*
RUN svn export -r "${VICE_SVN_REVISION}" https://svn.code.sf.net/p/vice-emu/code/trunk/vice /src/vice
WORKDIR /src/vice
# SVN_REVISION_OVERRIDE makes "x64sc -version" report the revision, so the host can check it.
RUN ./autogen.sh \
 && SVN_REVISION_OVERRIDE="${VICE_SVN_REVISION}" ./configure --prefix=/opt/vice --disable-pdf-docs \
      --without-pulse --without-alsa --disable-html-docs --with-sdl2=no --with-gtk3=no --enable-headlessui \
 && make -j"$(nproc)" && make install

FROM node:24-bookworm-slim
ARG C64RT_VERSION=latest
COPY --from=vice /opt/vice /opt/vice
ENV PATH=/opt/vice/bin:$PATH \
    C64RT_VICE=/opt/vice/bin/x64sc
USER node
WORKDIR /home/node
EXPOSE 6464
# --host 0.0.0.0 needs C64RT_HOST_TOKEN (or --token-file).
CMD ["sh", "-c", "exec npx -y --package=@henols/c64-re-tools@${C64RT_VERSION} c64-re-tools-host --host 0.0.0.0"]
