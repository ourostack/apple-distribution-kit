<!-- ourostack:brand:start -->
<p align="center">
  <a href="https://github.com/ourostack"><img src="https://raw.githubusercontent.com/ourostack/.github/main/brand/headers/apple-distribution-kit.webp" alt="Ouro at a packing bench wrapping green gift boxes that roll down a conveyor into a red wagon" width="100%"></a>
</p>
<!-- ourostack:brand:end -->

# Apple distribution kit

**Sign, notarize and ship native Apple apps from one manifest: Developer ID downloads, App Store review and TestFlight.** One JSON file says where the app goes; the kit plans the trip and runs it.

[The manual](docs/manual.md) · [TestFlight lane](docs/manual.md#testflight-lane) · [CI signing](docs/manual.md#ci-signing) · [More from Ouro](https://github.com/ourostack)

**Status:** pre-1.0. There is no npm package or release yet, so you clone and build it. Node 22 or newer.

## Quick start

```sh
git clone https://github.com/ourostack/apple-distribution-kit
cd apple-distribution-kit && npm ci && npm run build && npm link
cd /path/to/your-app
apple-distribution-kit manifest validate   # reads distribution/apple-distribution.json
apple-distribution-kit plan                # what it would do, as a dry run
apple-distribution-kit review login-services --root .   # Guideline 4.8 check before every App Store submission
apple-distribution-kit review screenshots --root distribution/app-store/screenshots   # no set shows a picture twice
```

`npm link` puts the `apple-distribution-kit` command on your PATH; without it, run `node dist/cli.js` from the kit's folder.

### Keep it current

`apple-distribution-kit update` brings your clone to the newest version. The new version is built beside the one you have and takes its place only if it starts, so a download or build that fails leaves you the command you had. It leaves a clone with changes of its own alone.

The agent plugin below updates itself, so its skills can name a command your kit doesn't have yet. When the kit is behind, any command says so. Where agents work, run `apple-distribution-kit update` on a schedule, such as every 15 minutes, and new commands are there before anyone asks for them. A kit from before `update` existed needs it by hand once: `git pull && npm ci && npm run build` in the clone.

## Agent plugin

[`plugins/apple-distribution`](plugins/apple-distribution) ships the kit's agent skills as a plugin: `build-native-apple-app`, `mac-app-distribution` and `sign-apple-apps`. They teach an agent to plan, build, sign, notarize and ship an Apple app with this kit. Install it on each computer where agents do Apple work, or they won't know what the kit can do. For Copilot CLI:

```sh
copilot plugin marketplace add ourostack/apple-distribution-kit
copilot plugin install apple-distribution@apple-distribution-kit
```

For Claude Code, run the same two commands with `claude` in place of `copilot`. Any other host that reads plugins can use that folder.

The installed plugin stays as it is until you turn on its updates. Do that in `~/.copilot/settings.json` for Copilot CLI and `~/.claude/settings.json` for Claude Code, by adding `"autoUpdate": true` to the entry the first command made:

```json
"extraKnownMarketplaces": {
  "apple-distribution-kit": {
    "source": { "source": "github", "repo": "ourostack/apple-distribution-kit" },
    "autoUpdate": true
  }
}
```

After that, a skill changed on `main` arrives by itself, with no version to raise. Copilot CLI updates the plugin when a session starts. Claude Code updates it in the background of an interactive session, and has the new skills at the next start or after `/reload-plugins`.

The plugin is only the skills: it doesn't install or update the `apple-distribution-kit` command, so do that as in the quick start, and [keep it current](#keep-it-current). The skills moved here from `ourostack/ouroboros-skills`.

## A minimal manifest

`distribution/apple-distribution.json` in your app:

```json
{
  "schemaVersion": 1,
  "app": { "name": "MyApp", "bundleId": "com.example.myapp" },
  "team": { "teamId": "ABCDE12345" },
  "channels": [{
    "id": "mac-download",
    "platform": "macos",
    "distribution": "developer-id",
    "bundleId": "com.example.myapp",
    "buildCommand": "xcodebuild -scheme MyApp -configuration Release archive",
    "packageCommand": "scripts/package-dmg.sh"
  }]
}
```

A channel's `distribution` is `developer-id` (a signed, notarized Mac download), `app-store` (Mac App Store review) or `testflight` (iOS beta).

## Exit codes

| Code | Name | Meaning |
| --- | --- | --- |
| 0 | `ok` | Success. |
| 1 | `error` | An error; the message says what to do. |
| 2 | `usage` | A missing or wrong argument; nothing was done. |
| 3 | `invalid` | The manifest or a value is invalid; the message says what to fix. |
| 4 | `no-input` | A file or login the command needs is missing or failed. |
| 5 | `unavailable` | Apple or a local tool did not answer; retry later. |

The full table and the `--json` error shape are in the [manual](docs/manual.md#exit-codes). Version 0.2.0 changed the codes from sysexits (64, 65, 66, 69).

## The manual

[docs/manual.md](docs/manual.md) has the rest:

- [Manifest Contract](docs/manual.md#manifest-contract): every field, with a full TestFlight channel.
- [TestFlight Lane](docs/manual.md#testflight-lane): upload, groups, tester notes and beta review.
- [App Review](docs/manual.md#app-review-watching-and-reading-rejections): watching a review and reading a rejection.
- [Guideline 4.8 login services](docs/manual.md#pre-submission-guideline-48-login-services): the check that Sign in with Apple is offered, entitled and first.
- [CI Signing](docs/manual.md#ci-signing): signing in CI with no certificate created per run.
- [Apple Developer inspection and guarded keys](docs/manual.md#apple-developer-inspection-and-guarded-keys): the `developer` commands.
