# PaNasMs Containers module

Containers is the Docker management module for
[PaNasMs](https://github.com/PaNasMs/panasms), a browser panel for managing a NAS
on Debian-based Linux. It sets up Docker Engine and Compose from the system's APT
sources, pulls images, creates containers from forms and manages images, networks,
volumes and the Docker data directory. Project website:
<https://panasms.github.io/>.

The module is a preview. The current version is 0.2.9. It requires PaNasMs core
`>=0.2.27,<0.3.0` and module API 1, and is published for ARM64 and AMD64.

## Install

Open **Modules** in the PaNasMs panel and install Containers from the catalog. The
module manager picks the package for your architecture. Signed packages and the
catalog are in the [module registry](https://panasms.github.io/module-registry/).

Only panel administrators can use Containers. Both the core gateway and the module
check this. Docker access is root-level access to the host, not a sandbox.

## What the preview does

- Detects Docker Engine and Compose, their versions, whether the daemon responds
  and conflicting installations. It requires Docker Engine 24 or newer and
  Compose 2.20 or newer.
- Installs missing compatible Debian packages from APT sources that are already
  configured. It does not replace an existing installation and does not remove or
  upgrade existing packages.
- Pulls images. Docker Hub tags load page by page, and other registries take a
  manually entered tag. Digest references are kept as entered. Typing an image
  name searches Docker Hub through the Docker Engine search API after two
  characters and a 400 ms pause.
- Shows whether an image matches the host OS and architecture, using registry
  metadata before the pull and the local image configuration after it. The status
  is "unknown" when metadata is missing or the CPU variant cannot be verified. The
  check does not cover emulation or an application's resource needs.
- Creates containers from a registry reference or a local image. The form covers published ports,
  environment variables, folders and networks. An optional web interface port adds
  an **Open web interface** link; the module does not assume that every published
  port serves HTTP.
- Starts, stops, restarts and removes containers. Each container has a page with
  details, live resource use, logs and form-based settings.
- Lists images, networks and named volumes, and creates and removes networks and
  volumes. Applications can share external bridge networks.
- Groups containers by the saved Compose services and replica counts. A project
  with one configured and observed container takes one row. Missing services,
  extra replicas, one-off containers, and services removed from the configuration
  stay visible. Project actions name the whole project. **Repair project** starts
  missing services from the saved configuration and pinned local images.
- Shows health checks, exit codes, restarts and out-of-memory events when
  Docker reports them. The detail view includes the last health check output.
- Moves the Docker data directory offline with a recovery journal (see below).
- Runs operations on the server, keeps them across page reloads and reports
  progress through WebSocket updates, Tasks and the top bar.

The UI is available in English, Russian and Ukrainian.

Open **Compose projects** to create a project in the service builder, paste YAML, or import a YAML file and its sibling .env from a local NAS folder through Files. Imported files are copied into a private managed workspace. The selected folder is the base for relative bind mounts. Editing either representation updates the same draft. The builder changes individual YAML fields and preserves comments and unknown options. Shared anchor definitions can be edited in YAML.

**Check configuration** resolves the draft with the installed Compose CLI and shows the services, images, mounts and ports. The plan marks each distinct image as local, missing or incompatible. On launch the NAS checks every missing reference in its registry before downloading any. If all are available it downloads the missing images, verifies the local platform and starts services from the checked IDs. By default the NAS reuses existing local tags, including latest. Registry or download errors keep the draft in the editor and identify the failing image. **Start project** (or **Apply and start**) rechecks the reviewed plan before starting a background operation. Stopping retains data. The project page links to individual service logs. External projects are listed for inspection. Existing managed projects without original source open with their previously stored resolved configuration. The
Applications tab is reserved for a future catalog and is hidden; old
`/containers/apps` links redirect to `/containers/containers`.

## Container controls

Open a running container and choose **Diagnostic console**. It runs one of
`id`, `pwd`, `date -u`, `uname -a` or `df -h` as the configured container user.
The image must provide the selected utility. The console sends no input and
displays the first 64 KiB of output. It stops waiting after ten seconds. A
disconnect or timeout can leave the command running in the container. Check
its state before retrying. Opening a shortcut or refreshing the page only
reads state.

The create and edit forms accept CPU percentages (100% equals one core) and
memory in MiB. Clear a field to remove that limit. The NAS checks the Compose
configuration before applying the changes. For managed Compose projects, edit
`cpus` and `mem_limit` in the project source.

In the desktop editor add **Container shortcut** and select a container. Each
shortcut uses the full container ID. If the container disappears, the shortcut
opens the container list. Select the replacement in the desktop editor.

In Docker settings add the exact registry host and optional port, a username
and a pull token. Use `docker.io` for Docker Hub. Credentials are shared by NAS
administrators. Prefer a read-only token and use a trusted connection to the
panel. The NAS uses `systemd-creds` with its host key to encrypt credentials at
rest. Only the username and host are visible in settings. The module sends
authentication to the local Docker daemon for matching registry checks and
image pulls, including missing images in Compose projects. Keep TLS verification
enabled on the daemon and use trusted registries.

Replacing or removing credentials cancels the module's outstanding requests
for that registry. Previously downloaded images remain available. Revoke a
token at the registry to disable all copies. A host reinstall may require you
to enter credentials again.

## Reusing a running service

In a new Compose project, choose **Check configuration**. The NAS compares
resolved image repositories with running containers before it checks for
occupied ports. It also recognizes the Docker Hub images `mongo` and
`mongodb/mongodb-community-server` as MongoDB alternatives. A different tag
can mean a different version. Compare the versions and configuration first.

Keep **Create a new container** or choose a running container and its network.
Select which services should join that network. All members of a shared
network can communicate. Use a user-defined bridge network. A project with
only one service links to the existing container instead.

Review the deployment plan. The project keeps the original YAML and applies
the connection to the resolved configuration. It skips the external service
and removes its startup dependency from the selected clients. The plan lists
environment keys where the NAS replaced the service hostname in a recognized
host field or connection URI. Check commands, other connection settings,
credentials and internal ports yourself. The NAS does not copy data or
credentials from the external service.

The NAS checks the container and network IDs before and after Compose starts
the project. It checks them before a project restart or an individual client
start or restart from the panel. These checks cover those moments only.
Docker resolves names at runtime. Use application authentication to verify
the peer. If a resource changes, review the connection in the editor.
Stopping or removing the new project leaves the external container running.

A project with a saved or previous external connection requires Containers
0.2.9 or later. Older versions cannot open this workspace format.

In the builder, select a restart policy or leave Docker's default. **On failure**
accepts a retry limit. An empty field or zero allows unlimited retries.

## Updating and restoring a Compose project

Open a managed project in the Compose editor. **Check configuration** uses
local images by default. To update mutable tags, select the registry refresh
option and review the plan. The NAS checks the registry before downloading
the first image. Tags can move between review and launch. The module checks
the downloaded images and starts services by local image ID. Digest references
and explicit local IDs stay fixed. Stopping and starting a saved project reuses
its recorded IDs. To replace a missing image, open the editor and review a new
deployment.

The NAS keeps one previous configuration in the root-only project workspace.
It includes the original YAML, environment, project directory, resolved
configuration fingerprint and local image IDs. A failed launch leaves the
new draft pending. Retrying it keeps the last working version available.
Projects created before this change have no rollback point until they receive
an update with a different configuration or image ID.

Choose **Review previous deployment** on an unchanged project. The NAS resolves
the saved source again, checks for changed configuration, unavailable paths
and port conflicts, and checks the exact local image IDs. If someone removed
an image, restore that image to the Docker store before trying again. Only
**Restore and start** applies the reviewed version. It can restart services.
Services absent from the restored file remain as orphans. Review them before
removing anything.

Rollback preserves the current contents of volumes and host directories. Back
up application data before a migration. Check that the older image can use the
current data before restoring a configuration.

## Compose integration boundaries

| Area | Current behavior and what adoption would require |
| --- | --- |
| External projects | The panel can inspect services. Docker labels alone cannot prove ownership of a directory or reconstruct overrides. To transfer control, first compare the supplied files, resolved service names, binds and named volumes with the running project. Keep the original files independent and confirm the handover before replacing services. |
| Remote sources | Import a reviewed local copy through Files. A future remote importer needs an immutable source revision, scoped access and a bounded download. The Docker host must never resolve arbitrary administrator-supplied URLs while checking a draft. |
| Support files | The editor reads a sibling `.env`. Includes, service environment files and file-backed secrets remain outside the workspace. A bundle importer would need an explicit file list, limits, a private staging directory and checks against links and paths outside it. Each revision would need its own copy. |
| Reverse proxy | Published ports alone cannot establish the intended hostname, protocol or trust boundary. Keep explicit web ports. A proxy integration would need a separate route owner, collision checks, certificate policy and a reversible publication step. |

## Creating a container

In **Create from image**, enter a short name such as `nginx`, a tag such as
`redis:7`, a digest reference, or a full registry address such as
`registry.example.org:5000/team/web:1.2`. You can also paste a
`docker pull` command with a single image, a Docker Hub repository link,
or an HTTPS registry address. The module converts links to Docker references.
Docker handles transport and authentication. Enter credentials in registry
settings. Links with embedded credentials, query strings or fragments are rejected.

**Check image** looks for a local copy. You can also choose a downloaded
image directly, even when Docker Hub is offline. For a missing image, review
the resolved tag and choose **Download and configure** in the footer.
The download runs in Tasks. The form opens the settings automatically once
the image is ready. Review the ports, environment and volumes before choosing
**Create and start**. The module uses the local image ID for creation.

The form checks the name, image, port mappings, NAS port availability and the web
interface port before it starts a background operation (`POST action/check`;
`POST action` repeats the check and answers 409 on a problem). Each problem is shown
next to its field and the form stays open. The operation checks again because the
NAS can change in between. If that second check fails, the module page and Tasks
show the error with a way to reopen the form with the values you entered.

By default each published port uses the container port number on the NAS. If that
port is taken, the form proposes a free one starting from the container port plus
8000 (or from 30000 to 39999 when that would exceed 65535), tries at most eight
candidates and says what it changed. `POST ports/check` flags a taken NAS port
while you edit a mapping. The module tests a port by binding it on the requested
address and closing it right away.

Default mappings publish the ports the image declares, on all IPv4 interfaces and
with the protocols the image declares. You can edit or remove them.

If the first launch fails, reopen the failed task to correct the settings or
retry the saved project. A fresh creation with the same name cannot overwrite
it. A successful launch closes the original retry.
For an unfinished creation from an older version, open the saved project,
correct its configuration and review it before applying the changes.

The settings form and Compose editor check the current revision and the
deployment plan before applying changes. A second tab with an older revision
must reload. The plan lists affected Backup plans when Backup is available.
Backup 0.1.14 checks service, replica and storage identity after recreation.
Older plans without a project ID may require selecting the replacement once.
Isolated restores no longer inherit project membership.

The module checks host paths and records the mounted filesystem for each
bind. It checks again before a managed launch, restart or rollback and asks
Compose to leave missing paths absent. Old projects acquire these records
when next applied or started. Each deployed service carries a digest of its
binds so the panel can still check a container left behind by a later edit.

Before starting the daemon, the panel reads restart policies and mount
metadata in the Docker data directory. It checks managed containers that
Docker can start automatically. A missing disk for one such container can
block daemon startup until the disk is reconnected. An inactive project
without an automatic restart does not block the other applications.
Docker can also start independently at boot. Keep automatic mount ordering
in place for every data disk. A direct Docker restart bypasses the panel’s
filesystem identity check.

User-correctable server messages are translated through the `server.*` locale
keys, and a Go test fails when a message has no entry.

## Docker storage

A fresh Docker installation needs an empty dedicated folder on a mounted,
persistent, local Linux filesystem. The module adds a systemd mount dependency
(`RequiresMountsFor`) to the Docker service, so Docker cannot write container data
to the system disk when that volume is missing.

For installations it creates, the module selects the classic Docker image store
before the Engine first starts. Docker 29 otherwise defaults to the containerd image
store outside `data-root`, which would leave images and container layers on the
system disk. Existing installations keep their storage driver and are never
switched between stores. Existing Docker configurations stay authoritative and are
not migrated automatically.

The storage settings move the Docker data directory with the Engine stopped and
keep a recovery journal. The original data is kept. Bind mounts outside
`data-root` are not moved. The move is refused, with an explanation, when the
containerd snapshotter store or Docker `live-restore` is enabled.

## Data, removal and recovery

- Configuration and history are stored in `/var/lib/panasms-containers`, readable
  by root only. Resolved Compose environment values are in root-only files there;
  do not attach them to public bug reports.
- Removing the module keeps its metadata, Docker itself and all application data.
  Running containers do not depend on the module service.
- Removing an application does not pass `--volumes`, so named volumes and host
  files remain. Deleting a named volume is a separate destructive action and fails
  while Docker reports the volume in use.
- Interrupted operations are not retried automatically. A failed Compose
  deployment may have created some resources; check them before retrying.

## Not included yet

- An application catalog or automatic application dependencies.
- Image builds, importing remote Compose sources, bundled support files and
  adopting Compose projects created outside the module. Such projects are shown,
  but the module does not rewrite their files.
- Reverse-proxy configuration for web interfaces.
- Tested coexistence of Docker's firewall rules with NAS connection sharing. No
  sharing group was active when this was last installed, so the combination is
  untested.

## Development

The UI is React and TypeScript built with Vite. The server is Go and talks to the
local Docker Engine over its Unix socket and to the Docker Compose v2 CLI for
projects. Dependencies pin published commits of the
[module SDK](https://github.com/PaNasMs/module-sdk), so no sibling checkout is
needed. Interface work follows the
[PaNasMs interface design standard](https://github.com/PaNasMs/panasms/blob/main/docs/ui-design-guidelines.md).

| Path | Contents |
| --- | --- |
| `frontend/` | Containers UI and `locales/` (`en`, `ru`, `uk`) |
| `cmd/server/` | Module service entry point |
| `internal/engine/` | Docker API client, setup, preflight checks, data migration and HTTP handlers |
| `scripts/` | `build.sh`, translation check and payload packaging |

You need Node.js 24, Go 1.26 or newer and Python 3. CI uses Go 1.27.1. The unit
tests do not need a Docker daemon. To build:

```sh
sh scripts/build.sh
```

The script runs `npm ci`, builds the UI, runs `go test ./...` (also available as
`npm test`) and `go vet ./...`, builds `dist/bin/server` with `CGO_ENABLED=0`,
checks that `ru` and `uk` have the same translation keys as `en` and writes
`dist/containers-<version>-<arch>.unsigned.zip`. The architecture comes from
`go env GOARCH`, and packaging fails if the server binary does not match it. Run
`go test -race ./...` as an extra check when you change concurrent code.

The unsigned payload cannot be installed directly. For a local test install, sign
`dist/bin` and `dist/ui` with `modules/build-archives.py` from the main PaNasMs
repository and a locally trusted key, then upload the archive in **Modules**. Never
put signing keys in this repository.

To test deployment on a disposable Docker host, first make sure a compatible
`alpine:latest` image is available locally. Run
`PANASMS_COMPOSE_ROLLBACK_QA=1 go test -run TestInstalledWorkspaceRollback ./internal/engine`.
The test creates a temporary project with networking disabled, checks its
environment after deployment, update and rollback, then takes it down.

To test reuse, run
`PANASMS_COMPOSE_REUSE_QA=1 go test -run TestInstalledReuse ./internal/engine`
on a disposable Docker host with `alpine:latest`. The client connects over
a temporary internal bridge. The test checks that project removal leaves
the external container running, then cleans up the test resources.

## Release

Update the version in `manifest.json`, `package.json` and `package-lock.json`
together, commit, then push a matching `vX.Y.Z` tag. The
[build workflow](.github/workflows/build.yml) builds both architectures on every
push to `main` and on pull requests. Only a version tag publishes a GitHub release
with the two unsigned payloads, and packaging fails if the tag does not match the
manifest version. The module registry imports, signs and publishes them. Signing
keys never enter this repository.

## License

Original code is licensed under
[Sustainable Use License 1.0](LICENSE). See [NOTICE](NOTICE) for third-party
components.
