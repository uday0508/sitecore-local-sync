# Changelog

## 0.4.4

- **Removed Start containers, Restart CM and Pull newest images.** Container start-up and image rebuilds differ too much between projects, so they stay with your project's `./up.ps1`. **Start Docker** now only opens Docker Desktop (switching to Windows containers if needed) and waits until Docker answers.
- Check setup still tells you why the CM container isn't healthy, with the line from its log, and **Show CM log** where it helps.

## 0.4.3

- **Check setup says why the local CM isn't up.** When the CM container runs but doesn't answer (the proxy's "404 page not found"), DevSync reads the container's health check and log and names the cause: license missing or expired, databases or Solr unreachable, a missing assembly in your build, an invalid config patch, a failing health check, or still starting. It shows the line from the log and the matching fix: **Restart CM** (new), **Start containers**, or what to do yourself.
- **Pull newest images works with starter-kit builds.** Instead of `docker compose build --pull` (which also tried to download images your project builds itself, and failed), DevSync downloads each Sitecore base image your Dockerfiles start from, then runs `docker compose build`.
- **Errors are shown in full.** A failed fix used to show only its first sentence ("Rebuilding the images failed."), which hid the reason.
- The Docker row shows when the CM container is unhealthy or still starting.

## 0.4.2

- **Local CM "404" read correctly.** When the local proxy (Traefik) has no healthy CM to send requests to, it answers 404. DevSync used to count that as "the CM answers" and then blamed the login. Now Check setup and the Sync card say the CM isn't up yet and offer **Start containers**.
- **Pull newest images really updates the base image.** Your CM image is built FROM the Sitecore base image, so pulling alone didn't refresh it. The fix now pulls, rebuilds with `docker compose build --pull`, then restarts the containers.
- **Starting containers copes with a slow first start.** If `docker compose up -d` gives up because the CM isn't healthy yet, DevSync waits for the CM and runs it again for the rest.
- **Clear reasons when containers don't start:** port in use (with the IIS hint), Docker on Linux containers, a missing `.env` value, a full disk, or the registry refusing the download, instead of just "failed".

## 0.4.1

- **Click to fix.** Check setup shows a button next to each problem DevSync can fix by itself: **Start Docker** (opens Docker Desktop, switches to Windows containers if needed, starts your containers and waits for the CM), **Start containers**, **Log in**, **Restore CLI**, **Install plugins**, **Update CLI**, **Trust certificate**, **Connect local CM**, **Pull newest images** and **Show CM log**. **Fix all** runs every fix that doesn't need asking, then the login. The problem banner on the Sync card has the same buttons. Changes to repo files (CLI update) and multi-GB downloads (new images) ask first. Command output goes to the Log tab.

## 0.4.0

- **Search the content tree.** The box above the tree now searches by name (or item ID) within the current site. Results are tree rows: tick to sync, expand to browse, click the path to show it in the tree, Esc to go back. A `/path` still opens it directly.
- **Local vs cloud base image.** Check setup now warns when your local CM base image is older than the cloud's 29 Nov 2026 base image (stricter `PipelineArgs` JSON serialization), lists where your C# code uses `PipelineArgs.CustomData`, and recognises the `PipelineArgs.DisableUnsafeSerialization` patch setting.
- **Big syncs don't time out.** If the CM times out preparing item data, DevSync retries with the Sitecore CLI's progressive metadata pull (CLI 6.0.23+) and keeps it on for the project. With an older CLI you get a clear "update the CLI" message.

## 0.3.7

- A 25-second demo of connect, pick, Sync to local and the report, at the top of this page.
- Shorter report text for orphaned items (the template ID shows once).

## 0.3.6

- **Login fixed: DevSync now runs the Sitecore login itself, always in the project folder.** Before, it typed the command into a reused "DevSync: Sitecore login" terminal, which could still be sitting in another project's folder. The new token then went to that project, and this one stayed expired however often you logged in.
- **Connect with an expired login starts the login straight away.** No extra notification, no terminal. The code to confirm shows at the top of the Sync card (with Copy and **Open sign-in page**).
- **When the login finishes, DevSync reloads the environments and reconnects by itself**, then loads the sites. If the login fails or is cancelled, the banner says so, with **Try again** and the command to run yourself.
- "Switch organization" (no sites visible) uses the same flow, logging out first so you can pick the organization.
- Reconnecting after user.json changes now only reacts to this project's user.json.

## 0.3.5

- **Searchable site picker for solutions with many sites.** Up to 5 sites stay one-click chips. With more, one search box replaces the wrapping chips: type part of a name or path, pick with the mouse or arrow keys and Enter, Esc to close. The list shows each site's path, marks the current site, and keeps "All content" at the top. The content tree keeps its full height.

## 0.3.4

- **Shorter, clearer messages everywhere.** Every problem is a short title plus one fix line, with the command in a chip you can copy (for example `.\up.ps1` or `mkcert -install`). Report rows, Check setup, toasts, the conflict dialog and the "no sites" notice were all rewritten.
- **Report rows are easier to scan.** "What happened" and "How to fix" are one sentence each; IDs and raw errors move to a small grey line under the row.
- **Less clutter in the Sync card.** Options are compact switches (descriptions in tooltips), there's one reason line under the button, and the connection pill no longer carries long suffixes.
- Counts read naturally ("1 conflict", "18 item files") instead of "(s)".

## 0.3.3

- **What blocks a sync is shown at the top of the Sync card**, not below the options: local CM not answering (with the Docker reason), login expired (with **Log in again**), can't connect, no local endpoint, same source and target. Each comes with the fix and a button, and the connection pill turns amber ("local CM not ready").
- **Buttons follow the state.** Sync and Preview are disabled until DevSync is connected, something is selected, and the local CM is ready, with the reason right under the Sync button. Dry run stays available when only the local CM is down (it only pulls).
- **Problems clear by themselves.** While the local CM is down DevSync re-checks every 10 seconds (and when you come back to the window), so starting Docker re-enables Sync without a click. The Sitecore CLI itself is checked once per session too.
- **Include media is off unless you switch it on**, also for profiles saved by earlier versions.
- **Delete profile works in VS Code.** The unclear "✕" is now a **Delete** button, shown only for a saved profile, with an in-app confirmation (VS Code blocks browser confirm dialogs, which is why nothing happened). The other confirmations use the same dialog.

## 0.3.2

- **Include media is off by default** (faster syncs). Saved profiles keep their own setting.
- **Sites for every user, not only Organization Admins.** The Authoring API's site list only answers for admins; DevSync now finds the sites in the content tree when it isn't allowed, so users with access to a site see it.
- **Local CM problems show up front.** Right after connecting (and before every sync), DevSync checks that the local CM answers and that the local endpoint allows writes. When it doesn't, the reason and the fix appear next to the Sync button: Docker not installed or not running, containers not started, CM still starting or unhealthy, untrusted certificate, endpoint without `--allow-write`. A sync no longer pulls for minutes and then fails at the push.
- **Environments survive a re-login.** If the Sitecore CLI login (or logout + login) drops endpoints from `.sitecore/user.json`, DevSync puts them back and uses the new login for them. A manual edit without a new login is left alone.
- **The UI refreshes after a login**: environments and sites reload and DevSync reconnects, whether the login ran from DevSync, a terminal, or VS Code.
- **"printed nothing for 10 minutes" is smarter**: while the Sitecore CLI is silent, DevSync checks whether the local CM (push) or the cloud (pull) still answers. If it does, the run continues (large media can take a while, up to 45 minutes of silence); if it doesn't, the run stops at once and says which side stopped answering.

## 0.3.1

- **Newer Sitecore CLI without the "cloud" keyword** (`dotnet sitecore login`, `dotnet sitecore project list`): supported alongside the "cloud" form. DevSync finds out which one your project's CLI understands, uses it for every command, and shows the matching login command everywhere (messages, the Log in terminal, Check setup).
- **"Connected · 0 site(s)" is explained**: when your CLI login is for a different organization than the environment's (it connects, but sees no content), DevSync says so, names the organization you are logged in to, and offers **Log in to the right organization** (logout, then login, so the browser asks for the organization). It reconnects by itself after the login.
- **Load my projects** shows which organization the list comes from, and warns when the selected environment isn't in it.
- **Check setup** shows the organization of your login, flags an environment from another organization, and says which CLI command form is in use.

## 0.3.0

- **Check setup**: checks the Sitecore CLI and plugins, the cloud login, Docker and the CM container, the local CM (certificate and Authoring API) and the age of the local CM base image, each with a fix. In the top bar, the connection dialog, after a failed sync, and as **DevSync: Check setup**.
- **Copy to another cloud environment** with Sitecore's Content Transfer API and Item Transfer API: same plan and dependencies as a local sync, parent folders included, `KeepExistingItem` for definitions, never deletes. Confirmation by name, typed for production-like environments.
- **MCP server for AI agents**: status, check setup, browse, preview, sync to local and last report. Registered for Copilot agent mode automatically; **DevSync: Copy MCP server settings** for Cursor, Claude and other clients.
- The headless CLI and the MCP server trust the local CM's certificate the same way the extension does.

## 0.2.6

- Clones: pushed without their clone link first and linked again after the push, so a clone saved before its source no longer stops the sync or leaves items without language versions. A clone whose source is missing in the cloud is synced as a regular item (reported) instead of being skipped.
- "validate --fix": items whose files it removes are now listed in the report.

## 0.2.5

- "Filesystem integrity validation found errors" no longer stops the sync: DevSync runs "sitecore ser validate --fix" and pushes again; any file SCS still rejects is left out and listed in the report.
- The push retries automatically when the local CM briefly stops answering.
- When a sync does stop, the report shows the actual error line from the Sitecore CLI instead of only "exited with code 1".

## 0.2.4

- Clones whose source item is missing locally no longer stop the push ("The clone source has incorrect value"). DevSync pulls the missing source from the cloud, pushes sources before their clones, and skips clones whose source doesn't exist in the cloud, with a report entry explaining how to fix '__Source Item'.

## 0.2.3

- **Resizable panels.** Drag the separator between *Pick content* and *Sync to local* (and next to *Activity*) to resize. Double-click resets; arrow keys work when a separator has focus (Shift for bigger steps). Sizes are remembered.
- The **Sync to local** button stays pinned at the bottom of its panel when the panel is short.

## 0.2.2

- **Include media** switch: turn it off to sync pages without the media library items they reference (faster for large sites). The report lists how many were left out. Media you select yourself is always synced. Saved with profiles.
- Solutions with many sites get a compact **Site** picker instead of a wall of buttons, so the content tree keeps its height. The current site is highlighted.

## 0.2.1

- **Layout that fits the editor.** With the Explorer or another panel open, *Pick content* sits above a compact *Sync to local* on the left, and *Activity* takes the full height on the right. Progress, the plan and the log stay on screen without scrolling.
- Narrow editors (a split view) get a single scrolling column. Starting a sync scrolls *Activity* into view.
- The top bar shrinks instead of overflowing, and the page is edge to edge (no default webview padding).

## 0.2.0

- **Full-screen DevSync in VS Code.** The extension now opens the same three-column screen as the desktop app in an editor tab, instead of separate sidebar views. It follows your VS Code theme.
- Desktop app and extension now share one host layer (`src/host/handlers.js`), so they behave identically.
- The workspace folder opens as the project automatically.
- **Pull latest from cloud** on a `.yml` and Page Builder links now open the panel and run there, so you see the plan, conflicts and report.
- Closing the DevSync tab during a run cancels it.
- Removed the separate *onConflict* and *maskPersonalData* settings. Both are now chosen in the panel, as in the desktop app.

## 0.1.1

- Expired Sitecore CLI login: a clear message with a **Log in** button that runs `dotnet sitecore cloud login` in a terminal in your project folder. DevSync reconnects automatically when the login finishes.
- "Add cloud environment" explains an expired login instead of showing raw CLI output.
- A rejected automation client ID or secret gets its own clear message.

## 0.1.0

First release of DevSync for VS Code, built on the same engine as the DevSync desktop app (v0.12.0).

- Cloud content tree with checkboxes, sites as roots, children loaded on expand
- Sync view: selection with scope per item, source → target, last-run status
- Sync, Preview plan and Dry run, with a cancellable progress notification
- Every dependency pulled automatically (templates, renderings, datasources, media, parent folders); items your local CM already has with the same ID are skipped
- "Only what changed" delta sync, per language, with cloud-deletion detection
- Same-path/different-ID conflicts: modal choice, or the `devsync.onConflict` setting
- Profiles (save, load, delete), shared with the desktop app
- Right-click a serialized `.yml` → **DevSync: Pull latest from cloud**
- `vscode://` links for the Sitecore Marketplace "Sync this page" handoff, validated and always confirmed
- Run lock: the tree and inputs are locked during a run; closing VS Code cancels it
- Local CM certificate: trusted through the OS store, mkcert's root, or `devsync.localCaCertificate`, never by turning checks off
- Reports in a themed panel, exportable as HTML or CSV
