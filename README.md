<p align="center"><img src="resources/icon.png" width="128" height="128" alt="DevCatz"></p>

<h1 align="center">DevCatz</h1>
<p align="center"><em>Finally, someone herds the cats.</em></p>
<p align="center">
  <a href="https://catzoid.com/devcatz">Website</a> ·
  <a href="https://catzoid.com/devcatz/download">Download</a> ·
  <a href="https://catzoid.com/docs">Docs</a> ·
  <a href="https://catzoid.com/community">Community</a>
</p>
<p align="center">If DevCatz helps you, a ⭐ on GitHub helps others find it.</p>

A local development environment for macOS (Apple silicon and Intel), Windows 10 / 11 and Linux. Drop a project folder in and DevCatz works out its stack and framework, runs it, and serves every site on its own `https://<name>.localhost` with a certificate your browser trusts — next to every runtime, database, storage, search engine, mail catcher, WebSocket server, tunnel and Docker setup it needs. Made for web developers who would rather build than set up. One app instead of a Dock full of them.

Part of [Catzoid](https://catzoid.com) — free, open-source developer tools with nine lives. All cats, no catch: no
account, no Pro tier, nothing locked behind a payment.

## What it does

- **Sites** — PHP, Node.js / Bun, Python, Ruby, Go and Rust projects detected with their framework and its version (Laravel, Next.js, Django, Rails, Gin …), each on `https://*.localhost`, monorepos and Git worktrees included.
- **Runtimes** — any PHP, Node.js, Bun, Python, Ruby, Go or Rust version per site, installed for you.
- **Services** — MySQL, MariaDB, PostgreSQL, Redis, Valkey, MongoDB, Elasticsearch; object storage (MinIO, RustFS, SeaweedFS, Garage, Ceph); search engines; WebSocket servers; a mail catcher; gateways; tunnels to share a site.
- **Docker** — works with the engine you have: DoCatz (recommended), OrbStack, Docker Desktop, Colima, Rancher Desktop, Kiri, Podman or Finch. **Run in** picks where each gateway and storage container runs.
- **Per site** — logs, `.env` editing, database links and migrations, the site’s API, Git with AI-written commit messages, Docker files generated from the stack.
- **Monitoring** — CPU, memory, disk and network of your sites and services, and of the whole Catzoid family when the other cats are installed. Close the window and its memory is freed; your sites keep running from the menu bar or tray.
- **AI, optional** — bring your own provider (Claude, OpenAI, Gemini, Ollama …); off until you switch it on. With [MCatzP](https://github.com/catzoidhub/MCatzP), your AI assistant can run DevCatz too (267 tools across the Catzoid apps, each change confirmed in the app).
- **The family** — databases open in [DBCatz](https://github.com/catzoidhub/DBCatz); sites become [DialCatz](https://github.com/catzoidhub/DialCatz) environments, its mock servers get their own `https://<name>.dialcatz.localhost` with **Write to .env**, and WebSocket servers open in DialCatz in one click; [DoCatz](https://github.com/catzoidhub/DoCatz) runs the containers.

## Install

Download the DMG from [catzoid.com/devcatz/download](https://catzoid.com/devcatz/download) — it picks the right
build for your Mac (Apple silicon or Intel, macOS 13 or later). Or with Homebrew — it asks you to trust a tap
that is not its own the first time:

```bash
brew tap catzoidhub/catz && brew trust catzoidhub/catz
brew install --cask devcatz
```

The macOS app is signed and notarized by Apple and updates itself: What's New opens on its own when an update is out (or Settings → About → Check for Updates). Settings → About is also where you rate DevCatz, under Support Catzoid.

Windows 10 / 11 (x64): `DevCatz-Setup-<version>.exe` from the same page or the
[latest release](https://github.com/catzoidhub/DevCatz/releases/latest). It installs for your account only. It is not code-signed yet (see Code signing below).

Linux (x64 and ARM64): `DevCatz-<version>-x64.AppImage` / `-arm64.AppImage` or `DevCatz-<version>-amd64.deb` / `-arm64.deb` from the same page or the
[latest release](https://github.com/catzoidhub/DevCatz/releases/latest). The AppImage offers to install itself into
`~/Applications` with a menu entry on its first run; the `.deb` suits Ubuntu and Debian. Neither is signed yet.

## Build from source

```bash
bun install
bun run dev          # run it in development
bun run typecheck
bun run package      # a signed DMG in dist/ (notarized when a notarytool profile is set up)
```

Found a bug? Use **Help → Report a Bug…** in the app, or [open an issue](https://github.com/catzoidhub/DevCatz/issues).

## Code signing

Windows: the installer is built by GitHub Actions from this repository but is **not code-signed yet**, so Windows
SmartScreen warns when you open it (*More info → Run anyway*). Signing is free for open-source projects through the
[SignPath Foundation](https://signpath.org), which asks for a project with more public use first — stars, forks,
issues, pull requests and write-ups all help us get there. macOS builds are signed with a Developer ID and notarized
by Apple. Linux packages are built by GitHub Actions from this repository too, and are not signed either. Full policy: [catzoid.com/legal/code-signing](https://catzoid.com/legal/code-signing).

## How it is made

DevCatz is made by one person, with two others helping, and its code is written together with
[Claude by Anthropic](https://www.anthropic.com/claude), an AI assistant. They decide what the cat does, designs
it, tries every feature on a real computer and reviews every change before it ships — Claude writes and explains the
code with them. Every commit Claude helped with says so (`Co-Authored-By: Claude`), so you can read, test or question
any of it. Found something that looks wrong? Open an issue — a person reads every report.

Catzoid is an independent project; it is not made, sponsored or endorsed by Anthropic.

## Licence

DevCatz is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License
as published by the Free Software Foundation, version 3. It comes with no warranty. See [`LICENSE`](LICENSE).

The names Catzoid and DevCatz and the Catzoid cat are trademarks and are **not** covered by the licence: a fork must
use its own name and icon. See [`TRADEMARKS.md`](TRADEMARKS.md).

Contributions are welcome — see [`CONTRIBUTING.md`](CONTRIBUTING.md). Before your first pull request is merged you
sign the [contributor licence agreement](CLA.md) through the CLA check on the pull request — you keep the copyright of
your work. Questions and bug reports: [`SUPPORT.md`](SUPPORT.md); security problems, privately: [`SECURITY.md`](SECURITY.md).

Copyright © 2026 Mahryan Rakhmatullah
