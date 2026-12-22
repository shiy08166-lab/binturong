# About this fork

English | [简体中文](./FORK.zh-CN.md)

Binturong is an independent, community-maintained fork of [T3 Code](https://github.com/pingdotgg/t3code),
the open-source coding-agent control plane by [T3 Tools Inc.](https://t3.codes) (Ping). This page
records where Binturong stands relative to upstream, in particular on user data.

## Relationship with upstream

- **Not affiliated.** Binturong is not published, endorsed, or supported by T3 Tools Inc. "T3 Code",
  "T3", and "T3 Connect" are the names of the upstream project and are used here only to identify
  what was forked. Binturong is the name of this fork.
- **Same license.** Binturong is released under the MIT license, like upstream. The original
  copyright notice in [`LICENSE`](./LICENSE) is kept intact, and the git history is preserved, so
  every contribution keeps its author.
- **Separate distribution.** Binturong releases come only from
  [`shiy08166-lab/binturong/releases`](https://github.com/shiy08166-lab/binturong/releases). Binturong
  is not published to the upstream npm package, the Apple App Store, or Google Play, and desktop
  builds check for updates in this repository only.
- **Give and take.** Upstream fixes are cherry-picked with their original commit message and a
  `(cherry picked from commit …)` trailer. Everything Binturong adds is MIT as well, and upstream is
  welcome to take any of it back.

## What Binturong changes

Binturong exists to iterate on ideas upstream has not shipped. The main addition is **HQ**: rooms
where several agents and people work on tasks together, with a moderator agent, cross-review
between agents, a "Needs you" inbox, standing rules, and follow-up reminders. The rest of the
product works as documented in [Docs](./docs/README.md).

Beyond features, the fork changes the product's defaults on data:

- Product usage telemetry is **off by default and ships without a destination** (see below).
- The upstream analytics key and ingest host are **not shipped**.
- Branding, install locations, the protocol handler (`binturong://`), and the CLI launcher
  (`binturong`) are Binturong's own, so it installs beside T3 Code without touching it.

## User data

- **Runs on your machine.** Binturong is local-first: threads, project files, and agent sessions
  stay on the computer that runs the server. HQ rooms and moderators run on your machines too.
- **No Binturong-operated servers.** The project has no account system, no relay, no analytics
  ingest, and no user database. This GitHub repository is its only infrastructure.
- **Your model requests are your own.** Prompts go directly from your machine to the AI provider
  you are signed in to (Anthropic, OpenAI, Zhipu, a local model, and so on). Binturong does not
  proxy, resell, or observe them.
- **Usage telemetry is off by default and ships without a destination.** A Binturong build sends
  product usage events only if you set `T3CODE_TELEMETRY_ENABLED=true` **and** provide your own
  `T3CODE_POSTHOG_KEY` and `T3CODE_POSTHOG_HOST`. Without both, nothing is sent. Events never
  contain prompts, responses, or file contents
  ([details](./docs/user/telemetry.md), [简体中文](./FORK.zh-CN.md#用户数据)).
- **Upstream cloud services are not wired in.** Code for T3 Connect (the T3 Tools account system
  and relay) is inherited from upstream, but Binturong builds ship without its endpoints and keys,
  so those features stay inactive unless you configure your own deployment. Remote access works
  over a local network, Tailscale, or SSH instead ([remote access](./docs/user/remote-access.md)).
- **No mobile app.** The crash and diagnostics reporting of the upstream iOS and Android apps does
  not apply to Binturong, which publishes no mobile app. The web UI works in a phone browser.

## Questions

Open an issue on this repository. For problems with the upstream product itself, contact
[T3 Tools](https://t3.codes).
