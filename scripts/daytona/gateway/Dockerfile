# Build with scripts/daytona as context. Do not copy host T3 state or credentials.
FROM oven/bun:1.3.14 AS bun
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git python3 tar gzip libstdc++6 openssh-client openssh-server \
    && curl -fsSL --retry 3 https://pkgs.tailscale.com/stable/debian/bookworm.noarmor.gpg -o /usr/share/keyrings/tailscale-archive-keyring.gpg \
    && curl -fsSL --retry 3 https://pkgs.tailscale.com/stable/debian/bookworm.tailscale-keyring.list -o /etc/apt/sources.list.d/tailscale.list \
    && apt-get update && apt-get install -y --no-install-recommends tailscale \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --shell /bin/bash user
WORKDIR /opt/daytona-gateway
COPY --chmod=0644 edge/Caddyfile ./edge/Caddyfile
COPY --chmod=0755 tunnel register register-manager check-link ready tailscale-up ./
COPY --chmod=0755 gateway/serve gateway/desktop-offer gateway/control gateway/gate ./gateway/
COPY --chmod=0755 manager/provision manager/activity manager/enroll ./manager/
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --chmod=0755 devbox ./devbox
COPY --chmod=0755 gateway/devbox /usr/local/bin/devbox
RUN chmod 0755 edge && chmod 0644 edge/Caddyfile
RUN sed -i 's/StrictHostKeyChecking=accept-new/StrictHostKeyChecking=yes -o GlobalKnownHostsFile=\/dev\/null/' tunnel \
    && grep -q 'StrictHostKeyChecking=yes' tunnel \
    && mkdir bin \
    && curl -fsSL --retry 3 https://github.com/caddyserver/caddy/releases/download/v2.10.2/caddy_2.10.2_linux_amd64.tar.gz -o /tmp/caddy.tar.gz \
    && echo '747df7ee74de188485157a383633a1a963fd9233b71fbb4a69ddcbcc589ce4e2cc82dacf5dbbe136cb51d17e14c59daeb5d9bc92487610b0f3b93680b2646546  /tmp/caddy.tar.gz' | sha512sum -c - \
    && tar -xzf /tmp/caddy.tar.gz -C bin caddy && rm /tmp/caddy.tar.gz \
    && curl -fsSL --retry 3 https://github.com/daytona/clients/releases/download/v2.21.0/daytona-linux-amd64 -o bin/daytona-cli \
    && echo '920fc48eddacf6f6d1cf6e83ed89b0fefaebddbc3639502c825ef67bb2555be8  bin/daytona-cli' | sha256sum -c - \
    && chmod 0755 bin/daytona-cli
COPY --chmod=0755 gateway/daytona ./bin/daytona
USER user
ENV HOME=/home/user PATH="/home/user/.local/bin:${PATH}" \
    DEVBOX_GATEWAY_STATE=/home/user/gateway-state T3CODE_HOME=/home/user/gateway-state/t3 \
    GATEWAY_PORT=13783 EDGE_PORT=18081 CONTROL_PORT=18083
WORKDIR /home/user
RUN mkdir -p "$DEVBOX_GATEWAY_STATE" && chmod 0700 "$DEVBOX_GATEWAY_STATE" && test -d "$DEVBOX_GATEWAY_STATE"
RUN curl -fsSL --retry 3 https://t3.codes/install.sh -o /tmp/install-t3.sh \
    && echo 'c2f9ff5bd69fef7e7b8f426e1d2f3b2b33c1ffc3d2e23b45961797132391e8c7  /tmp/install-t3.sh' | sha256sum -c - \
    && T3CODE_VERSION=0.1.18 sh /tmp/install-t3.sh \
    && rm /tmp/install-t3.sh && test -x /home/user/.local/bin/t3
RUN test -d "$DEVBOX_GATEWAY_STATE" && chmod 0700 "$DEVBOX_GATEWAY_STATE"
ENTRYPOINT ["/opt/daytona-gateway/gateway/serve"]
