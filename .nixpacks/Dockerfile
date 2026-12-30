FROM ghcr.io/railwayapp/nixpacks:ubuntu-1745885067

ENTRYPOINT ["/bin/bash", "-l", "-c"]
WORKDIR /app/


COPY .nixpacks/nixpkgs-31fb21469e34b6b5c7be77b9a35bae43d0c598e9.nix .nixpacks/nixpkgs-31fb21469e34b6b5c7be77b9a35bae43d0c598e9.nix
RUN nix-env -if .nixpacks/nixpkgs-31fb21469e34b6b5c7be77b9a35bae43d0c598e9.nix && nix-collect-garbage -d


ARG CI NIXPACKS_METADATA NIXPACKS_NODE_VERSION NIXPACKS_START_CMD NODE_ENV NPM_CONFIG_PRODUCTION
ENV CI=$CI NIXPACKS_METADATA=$NIXPACKS_METADATA NIXPACKS_NODE_VERSION=$NIXPACKS_NODE_VERSION NIXPACKS_START_CMD=$NIXPACKS_START_CMD NODE_ENV=$NODE_ENV NPM_CONFIG_PRODUCTION=$NPM_CONFIG_PRODUCTION

# setup phase
# noop

# install phase
ENV NIXPACKS_PATH=/app/node_modules/.bin:$NIXPACKS_PATH
COPY . /app/.
RUN --mount=type=cache,id=DqbfP9Wmyh0-/root/bun,target=/root/.bun npm install -g corepack@0.36.0 && corepack enable
# bun is the version package.json's packageManager names, not the one in the nix
# pin. The pin's bun 1.3.0 cannot read bun.lock (lockfileVersion 2): it printed
# "Unknown lockfile version ... Ignoring lockfile" and every deploy resolved the
# whole dependency tree fresh. --frozen-lockfile makes a lockfile the image
# cannot honour a failed build instead of a silent one.
RUN npm install --global --prefix /opt/bun "bun@$(node -p "require('./package.json').packageManager.split('@')[1]")" \
 && ln -sf /opt/bun/bin/bun /usr/local/bin/bun \
 && /usr/local/bin/bun --version
# The base image's PATH is only the nix profile and /usr/bin. /root/.profile below adds
# /usr/local/bin for the login-shell CMD, but `docker exec` and the compose health check
# (CMD bun -e ...) never read it, so without this they fail with "bun: not found".
ENV PATH=/usr/local/bin:$PATH
RUN ["bun", "--version"]
RUN --mount=type=cache,id=DqbfP9Wmyh0-/root/bun,target=/root/.bun /usr/local/bin/bun install --frozen-lockfile

# build phase
# noop


RUN printf '\nPATH=/app/node_modules/.bin:/usr/local/bin:$PATH' >> /root/.profile


# start
COPY . /app

CMD ["bun apps/web/src/build.ts && bun apps/web/src/server.ts"]

