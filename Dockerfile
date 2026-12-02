# =========================================================================
# ShipPulse image (Lab 8): the service, its synthetic users and the alert inbox,
# all zero-dependency Node.js, so one image serves three Deployments:
#   shippulse   -> node server.js      (default)
#   loadgen     -> node loadgen.js
#   alert-sink  -> node alert-sink.js
# Build stamp via build-args, as in Lab 7:
#   docker build --build-arg GIT_SHA=$(git rev-parse HEAD) --build-arg BUILT_BY=local -t shippulse:dev .
# MCA Trimester 5 - DevOps Lab 8 — Achindra Sharma (2547105)
# =========================================================================
FROM node:22-alpine

ARG APP_VERSION=2.0.0
ARG GIT_SHA=unknown
ARG BUILD_NUMBER=
ARG BUILT_BY=local
ARG BUILD_TIME=

LABEL org.opencontainers.image.title="ShipPulse (observable)" \
      org.opencontainers.image.source="https://github.com/Achindra2003/devops-lab8-observability-shippulse" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.authors="Achindra Sharma <2547105>"

ENV NODE_ENV=production PORT=3000 \
    APP_VERSION=${APP_VERSION} GIT_SHA=${GIT_SHA} BUILD_NUMBER=${BUILD_NUMBER} \
    BUILT_BY=${BUILT_BY} BUILD_TIME=${BUILD_TIME}

WORKDIR /app
COPY --chown=node:node package.json metrics.js server.js loadgen.js alert-sink.js ./
COPY --chown=node:node public ./public

# Numeric UID: Kubernetes runAsNonRoot can only verify numeric users.
USER 1000
EXPOSE 3000 9000 9095
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1
# exec form: node is PID 1 and receives SIGTERM directly
CMD ["node", "server.js"]
