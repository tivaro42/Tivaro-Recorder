# Tivaro Home Recorder setup

The recorder provides Tivaro browser pairing and storage setup. It requires the
Tivaro Firebase Hosting site and account API. Capture and playback are pending.

## Deploy in Dockhand

Paste [compose.yaml](compose.yaml) into a new stack on the Docker host and
deploy it. The default binds port 8787 to loopback and provides a Docker volume
for recordings. Open http://localhost:8787 on the Docker host. The first page
asks you to create the admin password. Once saved, sign in as `admin`.

To set up from another computer, forward the port over SSH and open
http://localhost:8787 in that computer's browser:

```sh
ssh -L 8787:127.0.0.1:8787 user@docker-host
```

For a headless Docker host, set `RECORDER_BIND` to that host's LAN IPv4
address in the Dockhand stack and redeploy. Open `http://<host-ip>:8787` from a
device on the same trusted network. On first run, copy the one-time setup code
from the recorder container logs into the password form. The code expires after
30 minutes. Restart the container to get a fresh code if needed.

For encrypted browser access, use a trusted HTTPS reverse proxy, set
`RECORDER_HOST` to its browser hostname and port, and forward that Host header.
Keep the setup port off the public internet.

If upgrading from the previous release, keep the old `RECORDER_ADMIN_PASSWORD`
for the first start. The recorder migrates it to a salted password hash in the
state volume. After confirming you can sign in, remove the old stack secret.

## Pair and choose storage

1. Click **Open Tivaro sign-in**. Select a profile, check the code, and approve
   the live IPTV sources the recorder may fetch.
2. Return to the recorder and click **Refresh status** to verify it is connected.
3. Choose a destination under **Recording storage**:
   - **SMB share** connects directly to a TrueNAS share over encrypted SMB 3.
     Enter the NAS hostname or IPv4 address, share name, optional existing
     subfolder, and an SMB account with read, write, and delete permissions.
     The Docker host does not need to mount the share.
   - **Docker volume** uses the volume created by the stack.
   - **Host directory** uses a directory mounted at `/recordings` inside the
     container. To enable this option, add a volume entry under
     `services.recorder.volumes` and substitute your existing host directory:

     ```yaml
     - type: bind
       source: /mnt/truenas/recordings
       target: /recordings
       bind:
         create_host_path: false
     ```

     Give UID 1000 read, write, and traverse access. If upgrading an existing
     stack with a bind mount, retain that mount when applying the new YAML.
4. Click **Test and save**. The recorder saves the destination after it has
   created, read, and deleted a test file. Use **Test saved destination** to
   recheck it without reentering the SMB password.

Keep the Docker state volume across upgrades. It stores the Tivaro recorder
credential and the SMB settings, including the password in a file readable by
the recorder user. Restrict Docker host and backup access to that volume.
Revoke Tivaro access from **Home Recorder → Manage paired recorder** on the
Tivaro website.

## Image publishing

The **Publish recorder image** workflow publishes AMD64 and ARM64 images to
`ghcr.io/tivaro42/tivaro-recorder`. Set the package visibility to Public in
GitHub Packages for anonymous pulls. GitHub manages repository visibility and
package visibility separately.

For local development, build with
`docker build -t ghcr.io/tivaro42/tivaro-recorder:latest .` and start with
`docker compose up -d --pull never` after setting `RECORDER_ADMIN_PASSWORD`.
