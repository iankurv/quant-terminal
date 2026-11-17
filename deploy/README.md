# Run Quant Terminal on an Oracle Cloud VM

This setup uses one Node.js process and one persistent data directory. Use an Always Free eligible Ubuntu LTS or Oracle Linux instance in your OCI home region and verify the selected shape and volumes against your tenancy's current limits. Use SSH keys and allow TCP 22 from your administrator IP. Allow TCP 80 and 443 in both OCI and the VM firewall when ready to enable HTTPS. The service listens on the VM's loopback interface at port 3777. Point a stable hostname at the VM's public IP. [Oracle Always Free resources](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm)

## Install the release

Install a supported Node.js LTS build for the VM architecture. Use Linux ARM64 for Ampere A1 or Linux x64 for the E2 Micro. Make its binary available at `/usr/local/bin/node` and confirm its version. Install Caddy as a system service using its official instructions for your Linux distribution. [Node.js downloads](https://nodejs.org/en/download), [Caddy installation](https://caddyserver.com/docs/install)

Transfer the verified source archive over SSH. Its root should contain `server.js`, `package.json`, `lib/`, `public/`, and `deploy/`. Keep local `.env` files, private state, logs, and keys outside the source archive. The following commands assume a dedicated VM and a first release:

```sh
release_id=release-1
release_archive="$HOME/quant-terminal.tar.gz"
release_dir="/opt/quant-terminal/releases/$release_id"
sudo useradd --system --user-group --home-dir /var/lib/quant-terminal \
  --shell /usr/sbin/nologin quant-terminal
sudo install -d -m 0755 "$release_dir"
sudo tar --extract --gzip --file "$release_archive" --directory "$release_dir" \
  --no-same-owner --no-same-permissions --no-overwrite-dir
sudo ln -s "$release_dir" /opt/quant-terminal/current
sudo install -d -m 0700 /etc/quant-terminal
sudo install -m 0600 "$release_dir/deploy/quant-terminal.env.example" \
  /etc/quant-terminal/production.env
sudoedit /etc/quant-terminal/production.env
```

Set the exact HTTPS origin and populate the Google OAuth values from the production web client. Register `https://YOUR_HOSTNAME/api/auth/callback` on that client. Set `QT_ADMIN_EMAILS` to the verified administrator and `QT_OWNER_EMAIL` to the verified owner of the existing workspace. For invite-only access, set `QT_ALLOWED_EMAILS` to a comma-separated list of invited Google email addresses, including the owner and every administrator. Store credentials only in the protected environment file. [Quant Terminal sign-in setup](../docs/authentication.md), [Google web application OAuth](https://developers.google.com/identity/protocols/oauth2/web-server)

To let any verified Google account register, set `QT_OPEN_REGISTRATION=1` and clear `QT_ALLOWED_EMAILS`. A populated invite list always restricts sign-in to those addresses. The service requires either a populated list or explicit opt-in for open registration. Restart the service after changing either setting. Administrator access still requires a verified email in `QT_ADMIN_EMAILS`.

If moving an existing installation, stop its server while taking the snapshot. Preserve account IDs and the matching user directories, default watchlists, and any owner workspace files you intend to migrate. Remove session records from the copied `auth.json` by setting its `sessions` array to `[]`. Copy only the selected data over SSH to `/var/lib/quant-terminal` while the new service is stopped. That directory and its files must be private to the `quant-terminal` service account. For a new installation, systemd creates the empty directory. Use a persistent disk mounted at this path if provisioning a separate data volume.

```sh
sudo install -m 0644 "$release_dir/deploy/quant-terminal.service" \
  /etc/systemd/system/quant-terminal.service
sudo systemd-analyze verify /etc/systemd/system/quant-terminal.service
sudo systemctl daemon-reload
sudo systemctl enable --now quant-terminal
sudo systemctl status quant-terminal
```

Before opening the public web ports, check the service from the VM. Replace the example hostname in these commands:

```sh
curl --fail --header 'Host: quant.example.com' http://127.0.0.1:3777/api/auth/session
curl --silent --output /dev/null --write-out '%{http_code}\n' \
  --header 'Host: quant.example.com' http://127.0.0.1:3777/api/state
```

The first response must show `mode` as `google`, `configured` as `true`, and `authenticated` as `false`. The second status must be `401`.

## Enable and verify HTTPS

Install the included Caddyfile on the dedicated VM and replace `quant.example.com` with the production hostname. If the machine already uses Caddy, add the site block to its existing configuration. Caddy passes the public Host header to the loopback service and flushes server-sent events as they arrive. The pilot's proxy rejects bodies over 24 MB and keeps shutdown and webhook testing off the public endpoint. [Caddy reverse proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy), [request body limit](https://caddyserver.com/docs/caddyfile/directives/request_body)

```sh
sudo install -m 0644 "$release_dir/deploy/Caddyfile" /etc/caddy/Caddyfile
sudoedit /etc/caddy/Caddyfile
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo systemctl reload caddy
curl --fail https://quant.example.com/api/auth/session
curl --fail https://quant.example.com/api/health
```

Check that the public health response reports liveness and version. Open the HTTPS URL in a browser and verify real Google sign-in, administrator access, and saved workspace data. For invite-only access, confirm that an account outside the list cannot sign in. For open registration, confirm that a new Google account can register. With a second signed-in account, check that its default watchlists load and the owner's private workspaces are inaccessible. Restart the Node service once and check persisted settings and alert stream reconnection. Use the deployment plan's staging workload before expanding the pilot to 30 active users. [Deployment plan](../docs/deployment-plan.md)

## Update and recover

Keep the previous release directory. Back up the persistent data directory to a private encrypted destination with the Node service stopped for a consistent snapshot. Keep a copy outside the VM and verify it restores to a clean directory. Preserve the protected production environment file separately.

Extract an update into a new root-owned release directory. Stop the service, point `current` at the new release with `sudo ln -sfnT /opt/quant-terminal/releases/RELEASE_ID /opt/quant-terminal/current`, then start the service and repeat the checks. If the update fails, stop the service and point the symlink back at the previous release. Restore a pre-update backup only if the update changed the data format and the previous version cannot read it. Preserve a copy of the failed data before restoring.

Check `sudo journalctl -u quant-terminal -u caddy -n 100` for startup and proxy errors.
