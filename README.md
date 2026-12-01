# Tivaro Home Recorder setup

The recorder provides Tivaro browser pairing and storage setup. It requires the
Tivaro Firebase Hosting site and account API. Capture and playback are pending.

## Deploy in Dockhand

Paste [compose.yaml](compose.yaml) into a new stack on the Docker host. Add a
stack secret named `RECORDER_ADMIN_PASSWORD` with a unique password of at least
16 characters. Deploy the stack. The default configuration binds port 8787 to
the Docker host's loopback interface and provides a Docker volume for storage.

Open http://localhost:8787 on the Docker host and sign in as `admin` with the
stack password. To open it from another computer, forward the port over SSH:

```sh
ssh -L 8787:127.0.0.1:8787 user@docker-host
```

Then open http://localhost:8787 in that computer's browser. For access from a
phone, use a trusted HTTPS reverse proxy on your home network. Set
`RECORDER_HOST` to the exact browser hostname and port and configure the proxy
to forward that Host header. Keep the setup port off the public internet.
Use the SSH tunnel or HTTPS proxy when entering passwords remotely.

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
