# syntax=docker/dockerfile:1
# One container for the API, its WebSocket and the dashboard, on SQLite with
# its files in /data (docs/installation.md, "Quick start"). Build it with
# `docker buildx bake` from the repository root: docker-bake.hcl supplies
# `server` (the server image) and `web-builder` (the dashboard's build stage).

FROM web-builder AS design
# The pinned Xenon Design styles, assets and notices, with a manifest of
# their hashes and the workspace pin's release commit.
RUN pnpm --dir web run design:static -- --out /build/design

FROM server

USER root
# 0700 and owned by the server account: a named volume mounted here starts so.
RUN mkdir -m 0700 /data && chown 10001:10001 /data
COPY --from=web-builder /build/web/dist /app/dashboard
COPY --from=design /build/design /app/dashboard/vendor/xenon-design
COPY --chmod=0755 entrypoint.sh /app/entrypoint.sh
USER xenonsync

# SQLite and the file store live on the /data volume. The entrypoint refuses
# another database: PostgreSQL installations use Docker Compose.
ENV DATABASE_URL=sqlite:///data/sync.db \
    DATABASE_MAX_CONNECTIONS=1 \
    FILE_STORAGE=filesystem \
    FILE_STORAGE_PATH=/data/files \
    BACKUP_DIR=/data/backups \
    DASHBOARD_DIR=/app/dashboard

ENTRYPOINT ["/app/entrypoint.sh"]
