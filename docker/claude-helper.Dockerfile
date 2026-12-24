# The optional "Claude subscription" helper: the small server in
# bridges/claude-code/, for a self-hoster who signs in with their own plan.
# Claude Code is downloaded from Anthropic, it is not part of this image: the
# container installs the pinned version from npm on its first start
# (bridges/claude-code/install.mjs). No Cobblr image installs it
# (scripts/no-published-image-carries-claude-code.test.ts).
# docs/operations/claude-subscription-helper.md.
FROM node:22-bookworm-slim

# Where the download is kept, owned by the user that writes it: a volume takes
# this ownership the first time it is mounted. VOLUME, so that a compose file
# without one still has somewhere to write.
RUN mkdir -p /opt/claude-cli && chown node:node /opt/claude-cli
VOLUME /opt/claude-cli

WORKDIR /app
COPY bridges/claude-code/bridge.mjs bridges/claude-code/lib.mjs bridges/claude-code/self-check.mjs bridges/claude-code/install.mjs ./
COPY bridges/claude-code/testing/mock-mcp.mjs ./testing/

ARG GIT_SHA=""
# THE ONE PLACE TO RAISE CLAUDE CODE (CLAUDE_CODE_VERSION in .env overrides it).
# "sonnet", "opus" and "haiku" mean the newest of each that this version knows.
ENV CLAUDE_CODE_PINNED_VERSION=2.1.357

ENV COBBLR_BUILD_SHA=$GIT_SHA \
    BRIDGE_HELPER=1 \
    BRIDGE_CLI_DIR=/opt/claude-cli \
    BRIDGE_TOKEN_FILE=/var/cobblr/claude-helper/secret \
    BRIDGE_MCP_RELAY_URL=http://api:4000/api/v1/hooks/mcp \
    BRIDGE_TIMEOUT_MS=180000 \
    DISABLE_UPDATES=1 \
    HOME=/tmp

USER node
EXPOSE 8766
# Healthy once Claude Code is in place; the start period covers the first download.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10m --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8766/health').then(r=>r.json()).then(h=>process.exit(h.installed===false?1:0)).catch(()=>process.exit(1))"
CMD ["node", "bridge.mjs"]
