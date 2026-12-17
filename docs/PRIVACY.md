# Privacy

Adaptive Reader is an offline reader. It has no accounts, no analytics, no telemetry and no advertising.

## Network

- **Android:** the app has **no internet permission**. It serves its own files from inside the APK and refuses every
  other request.
- **Windows / browser:** after installation the offline web app runs from the browser's cache with no server and no
  network. It is installed from a server on your own computer (`127.0.0.1:5180`), used only for installing and updating.
  Reading data is kept in the app's own browser profile (`%LOCALAPPDATA%\AdaptiveReader\profile`).
- The app never sends your documents, positions or settings anywhere.

## What is stored, and where

| Data | Where | Leaves the device? |
|---|---|---|
| Documents you import | the app's browser storage (IndexedDB) on this device | no |
| Reading position and speed per document, preferences, surfaces | the app's browser storage (localStorage) | no |
| Exported configuration or session journal | a file you choose to save (on Android, `Download/Reader/`) | only if you share the file |

A **session journal** records the reading actions of one session (positions, timings, settings), for your own analysis.
It is written only when you export it. Don't attach journals or your own documents to public bug reports.

## Android specifics

- Backup is off (`allowBackup="false"`): uninstalling deletes the app's data, and Android doesn't copy it to a new
  device. Use configuration export to keep your settings.
- For diagnostics the app can report the device model, Android version and WebView version to its own page; nothing
  stores or sends it.

## Reporting a privacy problem

Use private vulnerability reporting (see [SECURITY.md](../SECURITY.md)).
