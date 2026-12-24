#!/bin/bash
# story-api entrypoint (tools/docker/Dockerfile). start.sh stays as-is for the monq image.
# exec: node replaces bash, so it receives SIGTERM from tini and server.js can drain requests.
# No -r @esbuild-kit/cjs-loader: the app is native ESM on Node 22, and the loader made boot take ~31 s instead of ~2 s.
exec node --import ./src/otel.js ./src/server.js
