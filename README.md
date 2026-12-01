# Tivaro Home Recorder setup

This build supports browser pairing and storage permission checks. It requires the
updated Tivaro Firebase Hosting site and account API. It does not capture or play
recordings yet.

1. Mount your TrueNAS SMB or NFS share on the Docker host, or choose an existing
   local directory. Give the container's UID 1000 write and traverse permissions
   on that directory. Set `RECORDINGS_DIR` to its absolute host path.
2. From this directory, run
   `RECORDINGS_DIR=/path/to/recordings docker compose up -d`.
3. On the Docker host, open http://localhost:8787. From another computer you can
   forward the port with `ssh -L 8787:127.0.0.1:8787 user@docker-host` and open
   the same address in your browser.
4. Click **Open Tivaro sign-in**, or visit https://tivaro-ce352.web.app, sign in
   with Google, and enter the displayed code under **Home Recorder**.
5. Select a profile, check the code, and approve the live IPTV sources the
   recorder may fetch. Return to the setup page to check connection and storage.
   The storage check verifies directory permissions. It does not verify that the
   expected NAS filesystem is mounted.

The setup port binds to loopback by default. To open it directly on a trusted
home network, set `RECORDER_BIND` to the Docker host's LAN address and
`RECORDER_HOST` to the exact hostname or IP and port you open in the browser.
The page uses HTTP and displays an active pairing code. Keep the port off the
public internet and use the SSH forwarding option on networks you do not trust.

The Docker state volume stores the recorder credential. Keep this volume across
container restarts and restrict access to it. To disconnect a recorder, sign in
on the Tivaro website and choose **Home Recorder → Manage paired recorder** for
the relevant profile, then select **Revoke recorder access**.

## Deploy from Dockhand

Paste the contents of `compose.yaml` into a new Dockhand stack on the Docker
host that has your recordings directory. Set these stack environment variables
using your actual mount path and Docker host LAN IP:

| Variable | Example value |
| --- | --- |
| `RECORDINGS_DIR` | `/mnt/truenas/recordings` |
| `RECORDER_BIND` | `192.168.1.50` |
| `RECORDER_HOST` | `192.168.1.50:8787` |

Deploy the stack, then open `http://192.168.1.50:8787` from your home network.
The stack pulls the prebuilt image from GitHub Container Registry.

## Image publishing

The **Publish recorder image** workflow publishes AMD64 and ARM64 images to
`ghcr.io/tivaro42/tivaro-recorder`. The package owner must set the package
visibility to Public in GitHub Packages for anonymous pulls. GitHub manages
repository visibility and package visibility separately.

For local development, build the checkout with
`docker build -t ghcr.io/tivaro42/tivaro-recorder:latest .` and start Compose
with `docker compose up -d --pull never` after setting `RECORDINGS_DIR`.
