FROM python:3.12-slim

ARG INSTALL_URL_TOOLS=0

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    HOME=/tmp \
    AUDENTIFY_HOST=0.0.0.0 \
    AUDENTIFY_PORT=8765 \
    AUDENTIFY_PUBLIC_MODE=1 \
    AUDENTIFY_URL_MODE=0

# Minimal by default (curl + CA certs only); pass --build-arg INSTALL_URL_TOOLS=1 for hardened yt-dlp URL mode.
# Strip any setuid/setgid bits across the rootfs and create a fixed non-root UID/GID with nologin shell.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends curl ca-certificates; \
    if [ "$INSTALL_URL_TOOLS" = "1" ]; then \
      apt-get install -y --no-install-recommends ffmpeg nodejs; \
      pip install --no-cache-dir "yt-dlp[default]"; \
    fi; \
    rm -rf /var/lib/apt/lists/* /root/.cache /tmp/*; \
    find / -xdev -perm /6000 -type f -exec chmod a-s {} + 2>/dev/null || true; \
    groupadd --system --gid 10001 audentify; \
    useradd --system --uid 10001 --gid 10001 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin audentify

WORKDIR /app
COPY --chown=root:root app.py ./
COPY --chown=root:root audentify ./audentify
COPY --chown=root:root web ./web
RUN chmod -R a-w /app

USER 10001:10001
EXPOSE 8765
STOPSIGNAL SIGINT

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD curl -fsS --max-time 3 "http://127.0.0.1:${AUDENTIFY_PORT}/api/health" > /dev/null || exit 1

CMD ["python3", "app.py"]
