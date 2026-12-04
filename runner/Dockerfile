# Plano cloud runner: clones a project at a commit and runs it against a lake (e.g. S3).
#   docker build -f runner/Dockerfile -t plano-runner .
#   docker run -e PLANO_REPO=https://github.com/you/project -e PLANO_LAKE=s3://bucket/project/ plano-runner
FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=ghcr.io/astral-sh/uv:0.11 /uv /usr/local/bin/uv
WORKDIR /opt/plano
COPY pyproject.toml README.md LICENSE ./
COPY plano ./plano
RUN uv pip install --system --no-cache . && useradd -m plano
COPY runner/entrypoint.sh /usr/local/bin/plano-runner
USER plano
WORKDIR /home/plano
ENV UV_CACHE_DIR=/home/plano/.cache/uv
ENTRYPOINT ["plano-runner"]
