# Docker deployment

This folder holds an example for one instance of `blocknote-wopi` with Caddy as TLS proxy.

1. Copy `blocknote-wopi.env.example` to `blocknote-wopi.env`.
2. Set `BLOCKNOTE_WOPI_PUBLIC_URL`, `BLOCKNOTE_WOPI_WOPI_ALLOWED_ORIGINS`, and `BLOCKNOTE_WOPI_SESSION_SECRET`.
3. Set `BLOCKNOTE_WOPI_VERSION` to the release that you run. The default is `0.1.0`.
4. Run `docker compose --env-file blocknote-wopi.env up -d`.

Do not run more than one replica. See `docs/DEPLOYMENT.md` for the variables and the Drive settings.
