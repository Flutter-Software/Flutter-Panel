# Changelog

## Unreleased

### Extensions

TypeScript, React and Svelte extension pages build again. 0.2.75 shipped an empty `tsconfig.json` at the panel root, and esbuild read it while bundling the panel's own `react`/`svelte` packages, so every compiled page showed "Build failed … tsconfig.json: Unexpected end of file in JSON". The file has been removed. Plain HTML and Rust (WebAssembly) pages were not affected.

## 0.2.75

### Users

Admins can delete accounts from the bottom of a user's edit page. Deleting signs the user out everywhere and removes their API keys, one-time SSO links and subuser access; each server they were a subuser on logs "Removed <email>". The panel refuses to delete your own account, the last administrator, or anyone who still owns servers (delete those servers or change their owner first). `DELETE /api/v1/admin/users/:id`.

### Registration

Settings → Authentication has a new Registration card with two switches that save immediately:

- **Allow registration** (on by default). Turning it off hides "Create an account" on the sign-in page, closes `/register`, and stops SSO from creating accounts for people the panel doesn't know yet (they see "There's no panel account for you yet"). Admins can still add users, server invites still work, and a brand-new panel can always create its first admin.
- **Require email verification** (on by default). Turning it off lets new accounts sign in as soon as they register, with no SMTP needed. People who were waiting on a code can sign in too. The card warns when verification is on but email isn't set up, because sign-ups fail in that state.

Email verification now holds a sign-up until it's confirmed instead of creating an unverified account straight away. Until the code is entered, nothing is created: the username and email stay free, the sign-up doesn't appear in the users list, and signing up again with the same email replaces it. Unconfirmed sign-ups are discarded after 24 hours. Signing in with the password of an unconfirmed sign-up goes to the code step. Each code allows 5 wrong tries before you need a new one. Unverified accounts created by older versions still verify the old way.

`PATCH /api/v1/admin/settings/registration` takes `{ enabled, requireEmailVerification }`. `GET /api/v1/admin/settings` and the public `GET /api/v1/auth/setup` now include `registration`.

## 0.2.74

### Extensions

Extension zips can be up to 2 GB (was 50 MB) and unpack to up to 3 GB (was 200 MB). The upload is now sent as the file itself and unpacked from disk one file at a time, so a large extension no longer has to fit in the panel's memory, and each file's size and checksum are verified as it is written. `POST /api/v1/admin/extensions/upload` takes the raw `.zip` as the request body, with `?replace=1` to confirm an update; the old JSON body with `contentBase64` is no longer accepted. Password-protected and split zips are rejected with a clear message. Download as .zip stays limited to extensions of 200 MB or less.

Extension pages can render inline with `Flutter.ui.fit()`: no border or fixed-height box, the frame grows with the page and scrolls with the panel like a built-in page. The panel tells the page which part of it is on screen (`--flutter-viewport-top` / `--flutter-viewport-height`) so dialogs open where you are looking. Pages that don't call it keep the boxed frame.

Extension assets ending in `.glb`, `.gltf` and `.bin` are served with 3D model content types, so extensions can ship models for viewers such as three.js.

Extensions can be written in Svelte 5 with no build step. Point a page `entry` at a `.svelte` file and the panel compiles it (including `<script lang="ts">`, scoped styles and child components), bundles the Svelte runtime, and mounts it into the page. `.svelte.ts` / `.svelte.js` files can use runes for shared state. Compile errors show inside the page with file, line and column. The code scan reads `.svelte` files too.

Admins can see who made an extension: the `author` field in `extension.json` is shown next to the version on each row and in the enable/approve dialog, linked to `homepage` when set. Extensions that don't name one are marked "Unknown author". Extension pages receive it as `Flutter.context.extension.author` (and `ExtensionInfo::author` in the Rust crate).

### Eggs

Admins can download any egg as JSON: the download button on each egg in Admin → Nests, or **Download JSON** on the egg's edit page. The file uses the same PTDL_v2 format as **Import egg**, so it imports back into any Flutter panel unchanged (including whether the egg needs a port) and also into Pterodactyl or Pelican. The API route is `GET /api/v1/admin/eggs/:id/export`; application API keys need read access to Nests & eggs.

### Install

Running `install/ubuntu-24.04.sh` again from a separate checkout no longer deletes installed extensions. The installer copies the source tree with `rsync --delete`, which removed every folder in `/opt/flutter/extensions` that wasn't in the checkout. Installed extensions are now left alone, and `extensions/_sdk/` is still updated.

`install/connect-home-node.sh --listen-url` works for public IPs and Tailscale addresses. The daemon used to listen on 127.0.0.1 even without the Cloudflare tunnel, so a panel on another machine could never reach it. It now listens on 127.0.0.1 only behind the tunnel and on all interfaces otherwise, and `--host` (or `FLUTTER_DAEMON_HOST`) sets it explicitly. Switching an existing home node to `--listen-url` stops the old tunnel service, opens the daemon port in ufw when the firewall is on, and refuses a loopback listen URL.

## 0.2.73

### Admin

The admin dashboard is now called Overview. A colored card at the top shows whether the panel is up to date, has an update waiting, is installing one, or could not check, and links to Settings → Updates. Below it are links to the documentation, GitHub, issue tracker, and changelog, then a grid of cards for each admin area with a live count and a one-line status. Needs attention and Services sit at the bottom.

### API keys

Admin → API Keys lists every application key on the panel with its owner, access, last use, and expiry, and can revoke any of them. New keys can have full access or per-resource read or read-and-write access, and the key is shown once with a ready-to-run `curl` example. Creating and revoking keys here requires a signed-in browser session, so an API key cannot create other keys.

### Settings

Settings is a single row of tabs (General, Authentication, Email, Updates, Telemetry), each split into focused cards. A tab with unsaved edits shows a dot. Changes are saved from a floating "You have unsaved changes" bar that appears once something is edited, with Discard and Save changes (or Ctrl/⌘+S). Leaving a tab or the page with unsaved edits asks first. Branding previews the panel name, logo, and console tag as you type, and the logo accepts drag and drop. Email moves the port to match the chosen encryption and shows how the sender will appear. Sign-in warns when both SSO and passwords are off. Telemetry saves as soon as the switch is flipped.

### Notifications

Toasts have an icon per type (success, error, info, warning), a countdown bar, and pause while hovered. The same message raised again shows a counter instead of stacking. Errors stay on screen longer.

## 0.2.72

### Stability

A browser dropping a live connection, such as by changing page or closing a tab, could crash the API and return 500 on every request until it restarted. Those disconnects are now handled.

Updates no longer fail at the database step on panels with more than one Unassigned server.

### Telemetry

The panel can share anonymous telemetry: an install id, version, operating system, counts, file-download outcomes, and error reports with the message and stack trace. Emails, passwords, tokens, and database URLs are removed before sending. It is on by default. Turn it off in Admin → Settings, or set `TELEMETRY_DISABLED=true` on the panel host.

### Sign-in

The login, register, verify, and invite pages show the version with a tag icon. When telemetry is on, an amber icon sits beside it; hover, focus, or tap it to read what is shared.

### Appearance

Switching between light and dark is one smooth crossfade of the whole page. With Smooth transitions off, the theme changes instantly.

Power actions can sit in the server header. Choose Header Power Actions in Account → Appearance to swap the labeled buttons above the console for square icon buttons at the right of the header, available on every server page.

### Account

The Security page no longer shows a scrollbar.

### Files

The file list has Date modified and Date created columns, like Windows Explorer. Click a heading to sort newest first, then oldest first, then back to the normal order. The arrow beside it filters by group (Today, Yesterday, Last week, and so on) or a custom date range. Filtered-out files leave the selection, so bulk actions only touch what is on screen. Update the node daemon to see Date created; until then that column shows a dash.

## 0.2.71

### Dashboard

Server cards pick up live Docker state. A process that has stopped no longer stays on Running until you open the console.

### Account

Sessions name the browser and OS from the user-agent (and the device model when the browser sends it). The current session backfills IP when you open the page.

### Schedules

Task type and power dropdowns keep a single chevron and stay on one line in the editor.

## 0.2.70

### Startup

Egg variables show their description above the field. The startup command preview fills in `{{KEY}}` as you type. A port-named variable that is not on this server’s allocations warns “This port isn’t allocated.”

## 0.2.69

### Console

The command box suggests real commands for the server's egg as you type (Minecraft, Paper, Project Zomboid, Valheim, Palworld, Rust, ARK, Terraria, Source, FiveM). Tab or click to fill. Up and down move in the list while it is open; with an empty box they still walk history. Click $ or press Ctrl+Space to show every command for that egg.

## 0.2.68

### Dashboard

The server list fills CPU, RAM, and disk from the node (cached a few seconds, skipped when the node is down or the server is installing). Cards show a crash, a disk at 90%, or a node that missed its heartbeat, and those servers sort to the top. The same alerts show on the admin server list.

## 0.2.67

### Nodes

If UFW is already on, the node installer opens the daemon port and SFTP (2022 by default), not only 8080. Install commands use the node’s daemon port. The About page checks heartbeat, whether the panel can reach the daemon, whether this browser can, and whether the on-disk config matches the node’s ports. `/health` allows that browser check.

## 0.2.66

### Console

The log is still a React list, not xterm. Color codes from the process show as color. Up and down in the command box walk commands you already sent. Click a timestamp to copy that line. Select text for a Copy chip. All / Game / Flutter filters the buffer without hiding Flutter as a different stream.

## 0.2.65

### Files

Search filenames from the current folder. Paste `/home/container/...` or `sftp://` paths to jump to a file or folder. Copy path copies the container path. The editor can compare unsaved edits to the last saved version. Download sends a file to the browser, or a zip when you pick a folder or several items. Archive still leaves a `.tar.gz` on the server.

## 0.2.64

### Console

Install output is written on the node and comes back after a refresh. When a server dies, the console shows why: out of memory, stopped or killed from the panel, a crash with the exit code, or a failed install. Copy last 50 copies the visible lines without ANSI codes.

## 0.2.63

### Network

Allocations are no longer a read-only table. You can copy the address, set notes and an alias, make one primary, and open HTTP ports in the browser. The process uses the primary port after the next start.

## 0.2.62

### Activity

Each server has a timeline of who started it, edited files, restored a backup, changed a subuser, and similar actions. Filter by type, person, or search. File edits can be opened to see the lines that were added or removed. Repeated saves stack as a small pile of cards; hover for half a second to pick one, with edits at the top. File rows use icons for the file type and whether it was edited, created, or deleted.

### API

Account settings can create API keys. Account keys (`flc_`) call `/api/v1/client` as you, optionally limited to certain servers. Admins can also create application keys (`fla_`) for `/api/v1/admin`, with full access or selected scopes. The secret is shown once. Send it as `Authorization: Bearer`.

## 0.2.61

### Databases

Admins can add MySQL or MariaDB hosts. Servers with a database limit can create a database and user on those hosts, copy the connection details, rotate the password, and delete the database.

## 0.2.60

### Console

While history is loading, the console shows a spinner and “Loading console history…” instead of an empty pane.

### Files

Toasts pop in and fade out when they appear and dismiss.

### Server

The server header is a compact identity bar: back to the list, name, status pill, and copyable egg / node / address. Admins can open the current server in Admin from a link above Admin in the sidebar.

### Dashboard

The shared tab is labeled Shared with Me. Server counts use a squared badge instead of a circle.

### SFTP

The daemon now serves SFTP on the node’s SFTP port. Settings shows the address and username, and Launch SFTP opens a client. The password is the panel account password.

## 0.2.59

### Files

Folder navigation no longer breaks when you click quickly or double-click a row. The list ignores repeat clicks in the same spot, drops stale folder results, and keeps the current rows on screen until the next folder loads so the table does not collapse and jump. Click a row to open it, use the up arrow or path crumbs or Backspace to go up, and look for folder icons in the name column.

Right-click a file or folder to archive it as a `.tar.gz` in the current directory. If several rows are selected, the menu and the selection bar archive them together.

Checkboxes use a larger box and the whole cell as the click target.

Each file uses an outline icon for its extension, such as TS for `.ts` and JS for `.js`.

Upload and other progress use a thin bar at the very top of the page. Scrollbars use the same border color as the rest of the panel.

Errors such as binary files that cannot be edited appear as toasts. When files are selected, Move, Archive, and Delete replace Upload in the toolbar instead of covering the list.

## 0.2.58

### Files

Creating and renaming files or folders uses a modal instead of the browser prompt. You can also move files and folders between directories from the row menu or the selection bar.

## 0.2.57

### Console

Unlimited CPU, memory, and disk now show current usage next to an infinity icon, instead of a lone infinity character. This applies to the side cards and the CPU / memory graphs.

### Creating a server

The new-server page is laid out as Server and Network side by side, with Limits in a single row underneath.

After you pick an egg, an Advanced setup section appears. You can change that egg’s Docker image, startup command, stop command, and variables before the server is created. Those values are stored on the server and used when it installs and starts.

Extra ports starts as a dashed “Add another” control. Description is the same height as Egg and can be dragged taller. The save bar is smaller so it covers less of the form.

### Admin lists

Unlimited memory, disk, and CPU on the servers list and on a node’s server list use the same infinity icon.
