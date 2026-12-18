#!/bin/sh
# Named volume на static/uploads часто root-owned; процесс — uid 10001 (grosterhit).
set -e
mkdir -p /app/app/static/uploads
chown -R grosterhit:grosterhit /app/app/static/uploads
exec runuser -u grosterhit -- "$@"
