# Adaptive Reader

An offline reader in which reading modes are **configurations of shared components** rather than separate apps.
Classic pages, phrase-by-phrase stepping, paced reading with Play/Pause, a magnifier with context, an immersive
full-screen surface and RSVP (one word at a time) are all built from the same engine, renderer and settings.

**Status: experimental preview (alpha).** It works for personal reading, but its configuration formats may change and
it has been tried on few devices. No downloadable
builds are published yet: the Windows version installs from source (below), and an Android APK will follow.

## What it does

- Opens HTML and plain-text documents you import, and a small bundled library of public-domain books
  (see [`corpus/README.md`](corpus/README.md)).
- Reading modes in `configurations/modes/`: conventional pages, phrase, paced phrase or sentence, magnified
  (inline or pane), RSVP word. Device profiles (desktop, e-ink touch) and preference layers (for example large text)
  are combined with a mode.
- Remembers your position and speed per document on the device.
- Exports and imports configurations as files, and can export a reading-session journal (a file you save yourself).

## Install

| Platform | How |
|---|---|
| Android 11 or later (tested on one e-ink tablet) | a release APK from GitHub Releases **when one is published** (`dev.adaptivereader.app`); until then, build a debug APK from source. Needs an up-to-date Android System WebView: older ones (for example WebView 97) lack features the reader uses |
| Windows, as an offline web app | `npm run app:windows:release` installs "Adaptive Reader" into its own Chromium-based browser profile (`%LOCALAPPDATA%\AdaptiveReader\profile`) with Start Menu and Desktop shortcuts; after installation it runs with no server and no network. (`npm run app:windows` without `:release` installs the separate development edition, "Reader".) |
| Any modern browser, for development | `npm install`, then `npm run dev` |

## Build and test

Requires Node.js 22 or later. For Android: JDK 17, the Android SDK, and Gradle 9 (the project has no Gradle wrapper:
set `GRADLE` to a `gradle` executable, or have a Gradle 9 distribution in `~/.gradle/wrapper/dists`). The APK and
browser-test scripts read the source revision from Git, so build from a Git clone rather than a source archive.

```bash
npm install
npm test            # unit tests (Vitest)
npm run typecheck
npm run test:e2e    # browser tests (Playwright; installs browsers on first use)
npm run app:pwa     # offline web build
npm run app:android # debug APK (apps/android)
```

## Layout

```
packages/core     platform-independent TypeScript core: content, anchors, segmentation, state, configuration, timing
packages/dom      DOM renderer: projection, layouts, emphasis, input, reader
apps/lab          the reader UI (React) and its browser tests
apps/pwa          offline web app build and Windows installer
apps/android      thin Android wrapper (no internet permission)
configurations/   reading modes, device profiles, surfaces, preference layers
corpus/           bundled documents with provenance
fixtures/         controlled test documents and recorded session histories (synthetic)
tools/            device helper (adb) and fixture capture scripts
```

## Code comments

Comments and test names refer to milestone (R…, M…) and design-decision (O…, ADR-…) identifiers from the project's
development records, which are not published. Some comments also mention reviews, rulings or documents from those
records, and fixture provenance files name commits from the private development history; they are kept for context and
cannot be resolved publicly.

## Updating and removing (Windows)

- **Update:** run `npm run app:windows:release` again from a newer copy of the source. Your library, imported documents, reading positions and settings stay in the app's profile.
- **Remove:** delete the two "Adaptive Reader" shortcuts (Start Menu and Desktop) and the folder `%LOCALAPPDATA%\AdaptiveReader`. That folder holds all of the app's data: reading positions, settings and the app's copies of imported documents. Your original files are not touched.
- **If the app stops opening offline** (for example after the browser's site data was cleared), run the install command again. Data that's still in the profile is kept.

## Privacy

No accounts, no analytics, no network use by the app. See [docs/PRIVACY.md](docs/PRIVACY.md).

## Feedback

Bug reports and ideas are welcome through GitHub Issues. Security problems: see [SECURITY.md](SECURITY.md).
Please don't attach your own documents or reading history to an issue; describe the problem or use a public-domain text.

## Licence

Adaptive Reader's code is licensed under the [Apache License 2.0](LICENSE); see [NOTICE](NOTICE). Bundled documents
keep their own terms (see [`corpus/README.md`](corpus/README.md)). The libraries the app bundles are MIT or
BSD licensed; their notices are listed in [NOTICE](NOTICE).
