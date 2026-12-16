# Troubleshooting

| Symptom | Cause and fix |
|---------|---------------|
| `server` exits at startup mentioning `JWT_SIGNING_KEY` | The key is missing, shorter than 32 characters, or still contains `change-me` / `replace-me`. Generate one with `openssl rand -base64 48`. |
| `server` exits at startup mentioning `DATABASE_URL` and a placeholder | `POSTGRES_PASSWORD` still has the `.env.example` value. Set it with `openssl rand -hex 32`. PostgreSQL keeps the password it was first started with, so if the stack already ran once, also run `docker compose exec postgres psql -U xenonsync -c "ALTER ROLE xenonsync PASSWORD '<the new value>'"`. |
| `server` exits at startup naming another variable | Its value doesn't parse or is out of range; the message says what is expected. See [`deployment.md`](deployment.md#configuration-reference). |
| `docker compose` says `XENON_SYNC_VERSION is missing a value` | Follow the [prebuilt image setup](deployment.md#deploying-prebuilt-images-portainer-etc) to select a version available for both images and clear any shell override. |
| The extension says the Server URL must use `https://` | Only `localhost`, `127.0.0.1` and `[::1]` may use plain HTTP. Put a TLS proxy in front of `web` ([option D](installation.md#d-reverse-proxy-with-https)). |
| The dashboard signs you out immediately, or warns that the page is not using HTTPS | Session cookies are `Secure`; load the dashboard over HTTPS (or from `localhost`). |
| Registering returns `registration_disabled` | The server has `ALLOW_REGISTRATION=false`. Set it to `true` temporarily to add an account. |
| A user forgot their password | They reset it with their recovery code (**Forgot your password?** on the sign-in page). Without the code, run `docker compose exec server /app/xenon-sync-server delete-account <email>` once you've checked who's asking, and they register again. |
| The extension shows an "update the Xenon Sync extension" error | It met sync data written in a newer format. Update the extension; nothing is lost, and it retries automatically. |
| The extension cannot connect, and `curl https://<your server>/api/xenon/v1/version` does not print JSON with `"apiVersion":"v1"` | The address does not reach the server's API. Use the bare origin with no path, and check that the proxy forwards every path under `/api/` ([the server's address](installation.md#the-servers-address)). |
| Connecting fails with a certificate error | The browser does not trust the proxy's certificate. Use a publicly trusted certificate, as Caddy obtains automatically; a self-signed one works only after the browser trusts it. |
| Changes from another browser arrive only every few minutes, never at once | The WebSocket at `/api/xenon/v1/ws` does not get through the proxy, so the extension falls back to polling. Forward the `Upgrade` and `Connection` headers and allow long-lived connections ([option D](installation.md#d-reverse-proxy-with-https)). |
| Large history uploads fail with `413` | The proxy's request size limit is below the server's. Raise it, for nginx with `client_max_body_size 150m`. |
| The one-container image exits at its first start | It says why: a missing or unwritable `/data` volume, a volume other users can read, or leftover files without a database. See the list under [the quick start](installation.md#quick-start-one-container-with-sqlite). |
| After changing `DATABASE_URL` or `FILE_STORAGE` the server starts empty, refuses to start, or restore points answer `500` | A setting change never converts data. Put the old settings back, then move the installation with [`migrate`](deployment.md#moving-an-installation). |
| Everyone gets `429` rate-limit errors after one client misbehaves | The rate limiter sees all clients as the proxy's address. Make sure your proxy sets `X-Forwarded-For`, and see [`deployment.md`](deployment.md#real-client-ips-behind-that-reverse-proxy). |

For anything else, check `docker compose logs server` (or `docker compose -f docker-compose.standalone.yml logs`) and the extension's
service-worker console, then open an
[issue](https://github.com/xenonbrowser/sync/issues) (without secrets or
synced data in it).
