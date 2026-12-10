# DriveShelf

Track your drives, plan your bays and RAID pools, from a pile of disks to a rack of servers.

DriveShelf is a single-file web app. Open `index.html` in any modern browser: nothing to install, no build step, no server, no account. It can also run as an app on a NAS so every device shares the same data: see [Run it on TrueNAS](#run-it-on-truenas).

## Who it's for

On first launch DriveShelf asks what you're planning and sets itself up to match:

- **Just my drives**: a drive inventory with RAID pool planning, no servers or bays. Good for a drawer of disks, a desktop, or deciding what to buy.
- **One or more servers**: add servers from templates (generic 4 to 24-bay, Dell PowerEdge T320 and R720xd, HPE MicroServer, Synology DS920+ and DS1821+, Supermicro SC846, NetApp DS4246), or pick **Custom** and enter any bay count from 1 to 96.
- **Show me an example**: sample data with two servers and 14 drives to look around.

Nothing is locked in. Add or remove servers any time, or reopen the setup from **Settings → Data → Change setup**. Your drives, pools and notes are kept.

## Features

- **Drive inventory**: track drives by ID, size, type (HDD/SSD), make, form factor and last 4 of the serial. Rows, compact, tile and by-vdev views, filters, search, bulk add and bulk edit.
- **Servers and bays**: up to 24 servers with 1 to 96 bays each, drawn as chassis with drive sleds. Rename, resize, reorder or remove servers; click, shift-click and drag sleds to place, swap and eject drives, including between servers.
- **Vdevs and pools**: ZFS stripes, mirrors and RAIDZ1/2/3, or classic RAID 0/1/5/6/10. Usable space, redundancy, wasted space and failure tolerance update live, with warnings for risky layouts, mixed drive sizes, mixed HDD/SSD, and pools split across servers.
- **Datasets and space**: per-pool usage ring, dataset breakdown, encryption flags and diagrams of how data and parity stripe across drives.
- **Bay combos**: pool layouts generated from your own inventory and sized to fit your bays. Each pool is kept in one server, and drives noted as dead, failing or locked are left out.
- **Saved layouts and notes**: snapshot different plans and switch between them; attach notes to drives, vdevs and pools.
- **Customizable UI**: drag-and-drop section grid, saved views, 40+ themes, density and scale settings.
- **NAS sync**: fill in drives, pools, vdevs and datasets from a TrueNAS box with one click, or paste the output of a read-only command from any NAS or Linux machine with ZFS.
- **Disk usage**: a map of what really uses the space on your NAS, like WizTree. The Datasets view splits every pool and dataset into its own files, snapshots, child datasets and reservations. The Files view (app on the NAS only) scans folders and shows the biggest folders, files and file types.
- **Undo** for every change that moves or removes data.

## Saving

Changes save automatically to your browser's local storage. Use **Save file** to export everything (drives, servers, pools, notes, saved layouts and settings) as a `.json` file, and **Load file** to restore it on any device.


## Run it on TrueNAS

DriveShelf has an optional small server, packaged as a Docker image, so you can install it as a TrueNAS app (TrueNAS SCALE or Community Edition 24.10 or newer).

1. Create a dataset for its data, for example `tank/apps/driveshelf`, and give the `apps` user access to it.
2. Go to **Apps → Discover Apps**, click the **⋮** menu next to **Custom App**, choose **Install via YAML**, and paste the contents of [`compose.yaml`](compose.yaml). Change the volume path to your dataset (for example `/mnt/tank/apps/driveshelf:/data`).
3. Open `http://<nas-address>:8484`.

Every device that opens that address now shares the same drives, pools, notes and saved layouts. Display settings (theme, density, grid) stay per browser. On the first visit DriveShelf offers to move any drives saved in that browser onto the server.

If you publish the image yourself: the first time a version tag is pushed, GitHub Actions publishes `ghcr.io/joshjarm/driveshelf`. Set the package to Public once in GitHub's package settings, or TrueNAS can't pull it.

## Fill it in from your NAS

DriveShelf can read your NAS and fill in drive serials and models, sizes, HDD or SSD, which drives are in which vdev and pool (including SLOG, L2ARC, spare, special and dedup devices), datasets with used space and encryption, and drives with errors.

### With the app on TrueNAS

You need TrueNAS 25.04 or newer.

1. In TrueNAS, create a user with read-only admin access (or use your admin user). Go to **Settings ▸ My API Keys** (or **Credentials ▸ Users ▸ View API Keys**) ▸ **Add API Key**, and copy the key.
2. In DriveShelf, go to **Settings ▸ Data ▸ NAS sync ▸ Add TrueNAS**. The address is prefilled. Paste the key and choose which DriveShelf server the drives belong to.
3. Choose **Save and sync**, review the changes, then **Apply changes**. Use **Sync** any time later.

Good to know:

- DriveShelf only reads. It calls `system.info`, `disk.query`, `pool.query` and `pool.dataset.query` over HTTPS, and nothing else.
- TrueNAS revokes an API key that's ever sent over plain HTTP, so DriveShelf only uses HTTPS.
- It remembers TrueNAS's certificate the first time and warns you if it changes.
- The key is stored only on the server, in `nas.json` in the data folder, and is never sent back to the browser.
- Drives you already have are matched by full serial, or by the last 4 you typed. Pools that exist only in DriveShelf (plans) are left alone. Nothing changes until you apply, and Undo works.

### Any NAS or Linux box with ZFS

This also works with the single-file version. Click **Import from NAS…** and open the **Paste output** tab. Copy the read-only command, run it in a shell on the NAS (TrueNAS: **System ▸ Shell**; Proxmox or Linux: SSH; no root needed), and paste the output.

When the server is running, the same script is at `http://<nas>:8484/collect.sh`, so this works too:

```
curl -fsS http://<nas>:8484/collect.sh | sh
```

The script runs `lsblk`, `ls /dev/disk/by-path`, `zpool status`, `zpool list` and `zfs list`. All are read-only.

## See what uses the space

The **Disk usage** section maps your NAS by the space each thing uses. Click any block to go into it.

### Datasets

Every pool and dataset, split into the dataset's own files, its snapshots, its child datasets and any reservation, with the compression ratio. DriveShelf points out pools past 80% full and snapshots that hold a lot of space.

- With the app on TrueNAS, it loads by itself when you open the page (and again after 5 minutes), using the NAS you added under NAS sync. **Refresh** loads it again. This reads only pools and datasets; it doesn't change your drives or pools in DriveShelf.
- Without the app, paste the collector output (see [Any NAS or Linux box with ZFS](#any-nas-or-linux-box-with-zfs)). Output from an older copy of the command only has top-level datasets, so copy the command again.

The datasets are kept in each browser, not on the server.

### Files

Needs the app on the NAS. The app can only see folders you mount into it, so mount each pool read-only under `/scan`. In the app's YAML, under `volumes:`:

```
      - /mnt/tank:/scan/tank:ro
```

Update the app, open **Disk usage ▸ Files**, and choose **Scan**. DriveShelf reads every folder below and shows:

- a map and list of folders and files, by the space they take on disk (after compression), and their own size;
- the biggest files and the file types that take the most space.

Good to know:

- A scan only reads. It doesn't follow links, counts hard-linked files once and skips `.zfs` snapshot folders. Snapshots aren't files, so they show only in the Datasets view.
- The app reads as its own user (568, `apps`, in the YAML above). Folders that user can't open are counted and listed as unreadable, and the totals are low. To see everything, run the app as root (`user: "0:0"`); keep the `:ro` on the scan mounts.
- A pool with millions of files takes a few minutes. The results are kept in memory until the next scan or until the app restarts.
- Anyone who can open DriveShelf can see your file and folder names. Set `DRIVESHELF_PASSWORD` if others can reach it.
- Click **Browse files** on a dataset to open its folder in the Files view.

## Run it on any server with Docker

```
docker compose up -d
```

Or without Compose:

```
docker run -d --name driveshelf --restart unless-stopped   -p 8484:8484 -v /path/to/driveshelf-data:/data   ghcr.io/joshjarm/driveshelf:latest
```

The container runs as the `node` user (uid 1000) unless you set `user:` (or `--user`). Make sure that user can write to the data folder.

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `8484` | Port the server listens on. |
| `DATA_DIR` | `/data` | Folder where data is stored. |
| `SCAN_DIR` | `/scan` | Each folder inside it can be scanned in Disk usage ▸ Files. Mount pools here read-only. |
| `DRIVESHELF_PASSWORD` | unset | Turns on a browser password prompt (any username, this password). Recommended if DriveShelf is reachable beyond your LAN. |

## Run it without Docker

You need Node 18 or newer.

```
DATA_DIR=./data node server/server.js
```

Then open `http://localhost:8484`.

## Backups

With the server, your data lives in `data.json` in the data folder. DriveShelf also keeps automatic snapshots in `history/` (the newest 30, at most one every 10 minutes). **Save file** still works and is a good way to keep a copy elsewhere.

## Development

`npm test` runs the tests (Node's built-in runner, one file at a time). `npm start` runs the server. `DATA_DIR` defaults to `/data`, so set it locally, for example `DATA_DIR=./data npm start`. There are no dependencies to install.

## How it works

Everything lives in `index.html`: plain HTML, CSS and JavaScript with no dependencies.

Bays across all servers are stored as one flat array, and each server owns a contiguous slice of it. Drive placement, selection, drag-and-drop and undo work the same within a server and across servers, and a drives-only inventory is simply the case of zero servers. Setup choices only change data (which servers exist, which sections are visible), so there's a single code path for every kind of user.

The optional server is a few Node files that use only built-in modules. It serves the same `index.html` and stores the data, and the page detects it automatically. Opened straight from disk, it works as before.
