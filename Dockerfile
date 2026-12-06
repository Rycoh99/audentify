FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    AUDENTIFY_HOST=0.0.0.0 \
    AUDENTIFY_PORT=8765 \
    AUDENTIFY_PUBLIC_MODE=1

# Only curl + CA certs — no ffmpeg, no yt-dlp
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --no-create-home --shell /usr/sbin/nologin audentify

WORKDIR /app
COPY app.py ./
COPY audentify ./audentify
COPY web ./web

USER audentify
EXPOSE 8765

CMD ["python3", "app.py"]
