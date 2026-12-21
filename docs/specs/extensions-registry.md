# Extensions Registry

[LIVE · Task Node v2](../../superstructure/extensions-registry/component.toml)

## Where this lives in the app

The shell includes extension IDs in hash routing. The built-ins are Hive chat, Governance, Messages, Team, Hive Brain and Memory. [`src/app/app-shell-shared.jsx#APP_VIEWS`](../../src/app/app-shell-shared.jsx) · [`src/extensions/builtins.jsx#builtInTaskNodeExtensions`](../../src/extensions/builtins.jsx)

## What users can do

Messages and Team depend on their collaboration flags. Hive chat, Governance and Hive Brain opt out of the menu login prompt. The shell supplies a dedicated Hive chat button. [`src/extensions/builtins.jsx#builtInTaskNodeExtensions`](../../src/extensions/builtins.jsx) · [`src/app/App.jsx#App`](../../src/app/App.jsx)

## How it fits together (data layer, APIs & dependencies)

Definitions default to menu `more`, group `tools`, order 100 and a login prompt for menu navigation. The shell requests primary/insight, more/collaboration and more/insight. A default group alone yields no menu item. IDs start with a lowercase letter and contain 2–48 lowercase ASCII letters, digits or hyphens. [`src/extensions/registry.js#defineTaskNodeExtension`](../../src/extensions/registry.js) · [`src/app/App.jsx#App`](../../src/app/App.jsx)

The registry rejects duplicate IDs and sorts by order then ID. Menu lookup filters by menu, group and enablement. Direct view lookup only matches the ID. [`src/extensions/registry.js#createTaskNodeExtensionRegistry`](../../src/extensions/registry.js)

The renderer rechecks enablement and returns nothing for disabled views. Enabled components receive the definition’s props and a Suspense loading fallback. [`src/extensions/ExtensionSurface.jsx#ExtensionSurface`](../../src/extensions/ExtensionSurface.jsx)

## Migrations & Verification tests

### Verification tests

- [`scripts/extension-registry-smoke.mjs`](../../scripts/extension-registry-smoke.mjs)
