# For devbox checkout and CLI tools use Dockerfile.workspace with its own staging directory.
# Credential-free T3 cold-start probe. Build context: scripts/daytona/
# Only upload this file, entrypoint and ready. Use a private preview on 3773.
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git python3 tar gzip libstdc++6 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --shell /bin/bash user
COPY --chmod=0755 entrypoint ready /usr/local/bin/
USER user
ENV HOME=/home/user PATH="/home/user/.local/bin:${PATH}"
WORKDIR /home/user
# The official installer verifies the release archive against SHA256SUMS.
RUN curl -fsSL --retry 3 https://t3.codes/install.sh -o /tmp/install-t3.sh \
    && echo 'c2f9ff5bd69fef7e7b8f426e1d2f3b2b33c1ffc3d2e23b45961797132391e8c7  /tmp/install-t3.sh' | sha256sum -c - \
    && T3CODE_VERSION=0.1.18 sh /tmp/install-t3.sh \
    && rm /tmp/install-t3.sh \
    && test -x /home/user/.local/bin/t3
ENTRYPOINT ["/usr/local/bin/entrypoint", "serve"]
