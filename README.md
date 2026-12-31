# Tivaro Home Recorder setup

## Build this preview on Linux

From the extracted source folder run `docker compose -f compose.local.yaml up -d --build`.
For upgrades keep the existing Compose project name, mounts and volumes.
The standard compose.yaml pulls the published image and may predate this preview.

Open `http://<docker-host-ip>:8787` on your home network.
The recorder discovers the private IPv4 address on the host's default-route
interface. The first page asks you to choose an admin username and password of at least eight
characters. Existing accounts keep their credentials. Change your username
from the Admin account panel after signing in. Anyone who reaches the freshly deployed recorder from your
home network can set its initial password, so open it promptly.

This Compose file uses Linux host networking and needs port 8787 to be
available on the host. The recorder listens only on loopback and discovered
private IPv4 addresses. Keep it off the public internet. If Docker runs in a
VM, use the Docker VM's LAN address. The state volume preserves your
existing password, pairing, and storage settings on redeploy.

## Record on your local network

1. In Settings choose and test storage as described below.
2. Save one local Xtream playlist. Keep its device key private. The state volume contains the playlist credentials and key.
3. In Tivaro Preview 56 open Settings → Recordings → Tivaro Home Recorder. Choose the matching Xtream playlist and enter the private IPv4 address, port and device key. Choose **Test and connect locally**.
4. Choose **Record on Home Recorder** on a live or upcoming programme. Docker must remain running with access to the provider. Keep clocks synchronised. Requests are authenticated but HTTP exposes programme information to observers. Use only a trusted LAN.

## Optional Google remote recording

Click **Enable Google remote recording** in the recorder settings. This requires Tivaro's hosted account and recording services. In the app choose **Sign in with Google**, approve the same profile, check approval and select the matching approved source. Local and remote schedules are separate. Avoid overlapping bookings across modes if your provider limits connections.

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

## Manage recordings

After saving storage, the **Recordings** page lists supported video files
directly inside the configured destination. Select **Delete** and confirm to
remove a file. Use a dedicated recordings directory since this view also shows
supported video files you placed there yourself. **Settings** opens Tivaro
pairing, storage, the local admin account, and playlist management. Active and recent
recording jobs are shown above saved files. Use **Cancel** to prevent a
scheduled job from starting or **Stop** to end an active job and keep captured
video if available. Choose **Play from beginning** during an active recording
to watch the live playback copy on the recorder’s web page. Tivaro opens this
page in your browser when the recorder provides a reachable LAN address. Sign
in with the recorder’s web credentials. Playback copies are temporary and
separate from the file saved to SMB or your other destination. Use **Delete** on a finished or
failed job to remove it from the recorder and the Tivaro library. A deletion
requested in Tivaro waits for the recorder to acknowledge it. Recorder playlist edits apply locally
to the approved Xtream source; use Check live channels to query the provider.

The Google-account recording preview requires the matching Tivaro Android and
Firebase changes. After pairing an approved Xtream source and saving storage,
choose **Record on Home Recorder** from a live or future programme in the guide.
The recorder captures one Xtream stream at a time and reports status to
Firebase. It supports unencrypted HLS with MPEG-TS segments and direct MPEG-TS.
The recorder follows public CDN destinations automatically. Private delivery
addresses are allowed when configured as playlist servers. SMB
recordings spool to the Docker state volume and transfer after capture.

Automatic discovery and resume sync
are outside this preview.

## Image publishing

The **Publish recorder image** workflow publishes AMD64 and ARM64 images to
`ghcr.io/tivaro42/tivaro-recorder`. Set the package visibility to Public in
GitHub Packages for anonymous pulls. GitHub manages repository visibility and
package visibility separately.

For local development, build with
`docker build -t ghcr.io/tivaro42/tivaro-recorder:latest .` and start with
`docker compose up -d --pull never` after setting `RECORDER_ADMIN_PASSWORD`.
