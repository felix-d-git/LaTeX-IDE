# Server image. TeX Live comes from one of two places (build arg TEXLIVE):
#   apt  (default) - Debian's texlive-full in the image (~5 GB, TeX Live 2022).
#   host - nothing in the image; a TeX Live installation is bind-mounted read-only
#          at /data/texlive (the path it was installed to). Used on the Pi, where
#          TeX Live 2025 lives on the SSD and the SD card stays free. Only the shared
#          libraries it expects from the system are installed (XeTeX: fontconfig, xindy: ncurses).
# PANDOC=1 (default) installs pandoc for the Word/Markdown/HTML export, also in the
# image published on ghcr.io (sources of its static libs: docs/INSTALL-DOCKER.md; their
# copyright files: container-image.yml adds /usr/share/doc/pandoc/static-libs on top).
#
# Two stages: npm ci with dev and optional packages (esbuild, @napi-rs/canvas) only
# happens in the build stage, which is not part of the final image.
FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS build
WORKDIR /app
COPY package*.json ./
# With optional deps: esbuild needs its platform package (@esbuild/*).
# No lifecycle scripts of third-party packages (#177); only esbuild needs its own.
RUN npm ci --ignore-scripts && npm rebuild esbuild
COPY . .
# Bundle banner (build.js, server/lib/legal.js): same source link as /source in the final image.
# .git is not in the build context, so without SOURCE_URL both fall back to the version tag.
# container-image.yml passes the built tag/commit, docker-compose*.yml the values from .env.
ARG SOURCE_URL=""
ARG UPDATE_REPO=""
# esbuild is a dev dependency: build the client, then drop dev deps and optional ones
# (@napi-rs/canvas: only pdf.js under Node needs it, the app runs pdf.js in the browser).
# npm prune leaves the emptied scope folders (@esbuild, @napi-rs) behind.
# pdfjs-dist: the client is bundled and build.js copies only the worker and three wasm files to client/dist,
# the rest (cmaps, fonts, legacy build, QuickJS sandbox ...) is never served. katex: the bundle uses
# dist/katex.mjs, /katex serves dist/; src/ (own licenses, e.g. AMS METAFONT, MathJax) and the CLI go.
# Both lists = STRIPPED in scripts/licenses.js (test/licenses.test.js).
RUN node build.js \
    && npm prune --omit=dev --omit=optional \
    && find node_modules -mindepth 1 -maxdepth 1 -type d -empty -delete \
    && cd /app/node_modules/katex \
    && rm -rf src cli.js \
    && cd /app/node_modules/pdfjs-dist \
    && rm -rf cmaps standard_fonts legacy image_decoders web types wasm iccs build/pdf.sandbox*

FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e

# Repo-Zuordnung kommt vom Build (container-image.yml: github.repository), kein fester Name im Image.
ARG IMAGE_SOURCE=""
ARG IMAGE_AUTHORS=""
LABEL org.opencontainers.image.title="latex-ide" \
      org.opencontainers.image.description="Web-IDE fuer LaTeX-Projekte mit Live-Zusammenarbeit (AGPL-3.0-only). Drittsoftware, Paketliste und Quellcode-Angebot: /app/docs/INSTALL-DOCKER.md" \
      org.opencontainers.image.authors="${IMAGE_AUTHORS}" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.source="${IMAGE_SOURCE}"

# /source of the image (AGPL §13/§6): container-image.yml passes the tag or commit it built.
# Empty = default in server/lib/legal.js (tag of the package.json version); .env still wins.
ARG SOURCE_URL=""
ENV SOURCE_URL=${SOURCE_URL}

ARG TEXLIVE=apt
ARG PANDOC=1
# latexmk and several TeX Live scripts are Perl.
# The slim base keeps only /usr/share/doc/*/copyright; keep NOTICE files as well.
RUN printf 'path-include /usr/share/doc/*/NOTICE*\n' > /etc/dpkg/dpkg.cfg.d/zz-keep-notices \
    && apt-get update \
    && apt-get install -y --no-install-recommends perl ca-certificates \
    && if [ "$PANDOC" != "0" ]; then apt-get install -y --no-install-recommends pandoc \
      && echo "WARNING: PANDOC=1: copyright notices of the libraries statically linked into pandoc (/usr/share/doc/pandoc/static-libs) are only added by container-image.yml; add them with scripts/pandoc-copyright.py before redistributing this image (docs/INSTALL-DOCKER.md)." >&2; fi \
    && if [ "$TEXLIVE" = "apt" ]; then apt-get install -y --no-install-recommends texlive-full latexmk; \
      else apt-get install -y --no-install-recommends libfontconfig1 libncurses6; fi \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=build /app /app
# DEBIAN-PACKAGES.txt: exact versions for the source offer (docs/INSTALL-DOCKER.md),
# written after COPY so nothing from the build context can replace it.
RUN dpkg-query -W -f='${Package}\t${Version}\t${source:Package}\t${source:Version}\t${Built-Using}\t${Static-Built-Using}\t${X-Cargo-Built-Using}\n' > /app/DEBIAN-PACKAGES.txt \
    && mkdir -p /app/data && chown node:node /app/data

# A mounted TeX Live wins over the Debian one.
ENV PATH="/data/texlive/2027/bin/aarch64-linux:/data/texlive/2027/bin/x86_64-linux:/data/texlive/2026/bin/aarch64-linux:/data/texlive/2026/bin/x86_64-linux:/data/texlive/2025/bin/aarch64-linux:/data/texlive/2025/bin/x86_64-linux:${PATH}" \
    DATA_DIR=/app/data \
    NODE_ENV=production
USER node
EXPOSE 3077
CMD ["node", "server/index.js"]
