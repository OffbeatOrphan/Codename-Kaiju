<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/banner-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme/banner-light.png">
    <img alt="Codename: Kaiju" src="docs/assets/readme/banner-light.png" width="600">
  </picture>
</p>

# Codename: Kaiju

[![Codename: Kaiju CI](https://github.com/OffbeatOrphan/Codename-Kaiju/actions/workflows/ci.yml/badge.svg)](https://github.com/OffbeatOrphan/Codename-Kaiju/actions/workflows/ci.yml)

Find a film or an episode on Usenet and play it in Stremio, or another player, at its original quality. Codename: Kaiju runs on your own computer, with your own Usenet provider and indexers.

When you press play, Codename: Kaiju checks a release before it plays it, and moves on to the next one when it is broken. Its own streaming program, the Yamata Reactor, does the checking and the streaming. It is part of Codename: Kaiju, so there is nothing else to install or set up.

## What you need

- A Linux computer (64-bit Intel or AMD) with Docker and Docker Compose already installed
- A Usenet provider
- At least one indexer
- A free TMDB key (setup asks for it, and it takes about two minutes)

## Install

1. Open the [latest release](https://github.com/OffbeatOrphan/Codename-Kaiju/releases/latest).
2. Copy its install line into a terminal, and type your password when asked.
3. Open Codename: Kaiju from its new icon. First-time setup starts by itself.

More: [installing, updating and removing](INSTALLATION.md), and [first-time setup](SETUP.md).

## Developing

[DEVELOPING.md](DEVELOPING.md) says how Codename: Kaiju is built and tested.

Keep passwords, API keys, logs and your own settings out of Git.

## Where it came from

Codename: Kaiju started in November 2026 from v1.4.1 of an MIT-licensed project, and much of it has been rewritten since. LICENSE keeps that project's copyright notice.

## License

[MIT](LICENSE).
