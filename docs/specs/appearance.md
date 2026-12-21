# Appearance

[LIVE · Task Node v2](../../superstructure/appearance/component.toml)

## Where this lives in the app

Settings → General (`#settings/general`) offers System, Light and Dark. [`src/app/app-shell-shared.jsx#settingsPageFromLocation`](../../src/app/app-shell-shared.jsx) · [`src/features/settings/AppDialogs.jsx#GeneralSettings`](../../src/features/settings/AppDialogs.jsx)

## What users can do

The preference applies on this device. The store saves it under `tasknode.appearance.v1`. A failed write still applies the selection and shows a session-only notice. [`public/theme-init.js#setPreference`](../../public/theme-init.js) · [`src/features/settings/AppDialogs.jsx#GeneralSettings`](../../src/features/settings/AppDialogs.jsx)

## How it fits together (data layer, APIs & dependencies)

The initialization script reads storage before the React app mounts. Missing or unrecognized preferences use System, which follows the browser’s dark-mode query and falls back to light. [`index.html#theme-init.js`](../../index.html) · [`public/theme-init.js#normalize`](../../public/theme-init.js) · [`public/theme-init.js#apply`](../../public/theme-init.js)

The store sets document theme attributes, color scheme, background and theme color. While subscribed it listens for system and local storage changes. React reads the shared snapshot. [`public/theme-init.js#apply`](../../public/theme-init.js) · [`public/theme-init.js#connect`](../../public/theme-init.js) · [`src/theme/use-appearance.js#useAppearance`](../../src/theme/use-appearance.js)

Standalone pages using the shared head load the same store and a page subscription script. [`server/appearance-page.js#appearancePageHead`](../../server/appearance-page.js) · [`public/theme-page.js#connect`](../../public/theme-page.js)

## Migrations & Verification tests

### Verification tests

- [`scripts/theme-store-smoke.mjs`](../../scripts/theme-store-smoke.mjs)
