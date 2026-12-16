#!/usr/bin/env bash
# Fails when an image names a host of the managed service, its providers or
# the aggregate reporting, so the server and dashboard it holds cannot reach
# them (docs/installation.md, "Managed or self-hosted"). The dashboard shares
# translations with the account portal, so provider names appear; their hosts
# must not. A scan that cannot run fails too. Run by standalone/check.sh and
# conformance/operators.sh.
#
#   standalone/no-managed-hosts.sh <image>...
set -euo pipefail

[ $# -gt 0 ] || {
    echo "no image to scan" >&2
    exit 1
}
for image; do
    # grep exits 1 when it finds nothing, and 2 when the scan fails.
    if managed=$(docker run --rm --user 0 --entrypoint sh "$image" -c '
        dirs=; for d in /app /usr/local/bin /usr/share/nginx /etc/nginx; do [ -d "$d" ] && dirs="$dirs $d"; done
        [ -n "$dirs" ] || { echo "nothing to scan" >&2; exit 2; }
        grep -a -o -i -h -E -r "([a-z0-9-]+\.)*(convex\.(cloud|site|dev)|posthog\.com|resend\.(com|dev)|vercel\.(com|app)|xenonbrowser\.com)" $dirs'); then
        echo "$image names a managed service: $(sort -u <<<"$managed" | tr '\n' ' ')" >&2
        exit 1
    elif [ $? != 1 ]; then
        echo "could not scan $image" >&2
        exit 1
    fi
done
