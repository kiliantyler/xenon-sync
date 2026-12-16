#!/usr/bin/env bash
# Fails when an image names a host of the managed service, its providers or
# the aggregate reporting, so the server and dashboard it holds cannot reach
# them (docs/installation.md, "Managed or self-hosted"). The dashboard shares
# translations with the account portal, so provider names appear; their hosts
# must not. Run by standalone/check.sh and conformance/operators.sh.
#
#   standalone/no-managed-hosts.sh <image>...
set -euo pipefail

for image; do
    managed=$(docker run --rm --user 0 --entrypoint sh "$image" -c \
        'grep -a -o -i -h -E "([a-z0-9-]+\.)*(convex\.(cloud|site|dev)|posthog\.com|resend\.(com|dev)|vercel\.(com|app)|xenonbrowser\.com)" -r /app /usr/local/bin /usr/share/nginx /etc/nginx 2>/dev/null | sort -u' || true)
    if [ -n "$managed" ]; then
        echo "$image names a managed service: $managed" >&2
        exit 1
    fi
done
