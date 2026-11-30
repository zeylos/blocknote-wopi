# Docker deployment

This folder holds an example for one instance of `blocknote-wopi` with Caddy as TLS proxy.

1. Copy `blocknote-wopi.env.example` to `blocknote-wopi.env`.
2. Set `BLOCKNOTE_WOPI_PUBLIC_URL`, `BLOCKNOTE_WOPI_WOPI_ALLOWED_ORIGINS`, and `BLOCKNOTE_WOPI_SESSION_SECRET`.
3. Set `BLOCKNOTE_WOPI_VERSION` to the release that you run. The default is `0.1.0`.
4. Run `docker compose --env-file blocknote-wopi.env up -d`.

This file runs one replica. Do not start a second replica of the service on the same host. For one replica on each of several VMs, use the commented block of `compose.yaml`, give each VM the same session secret and the same proof key (see `docs/DEPLOYMENT.md`, section "Proof key"), and read `docs/HIGH-AVAILABILITY.md`, section "VMs and other platforms".

For several VMs:

- Mount the same proof key file at `BLOCKNOTE_WOPI_PROOF_KEY_PATH` on each VM before the first start. The named volume of this file gives each VM its own key.
- Publish port 8080 on the private address of the VM only, for example `10.0.0.1:8080:8080`. Docker publishes a port past the host firewall.
- End the TLS at the load balancer. Three Caddy instances that ask for the same certificate can fail the ACME challenge. Otherwise use a DNS challenge or a shared certificate store.

See `docs/DEPLOYMENT.md` for the variables and the Drive settings.
