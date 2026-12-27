# Changelog

## [Unreleased]

**The default port is now `29850` instead of `8080`**, which many other tools use. If your settings still have `8080`, the Daemon and the plugin each move to the new port once, so update both. Other ports, `--port` and ports set in a place config stay the same. To keep `8080`, set it again in both, or add `port = 8080` to the place config.

### Daemon

- New: The place config (`ServerStorage.Azul.Config`) can now set `port`, `scriptExtension`, `suffixModuleScripts` and `rewriteSelfRequires`, so everyone who syncs a place uses the same ones. It overrides your user config, and flags like `--port` override both.
  - Azul reads them from the synced file before Studio connects, so they have to be plain values (e.g. `port = 8888`).
- New: Added `azul config --place`, which opens the place config, and `azul config --json`, which prints the port and paths in effect so other tools can use them.
- New: Live sync refuses a place other than the one the project was last synced with (e.g. two projects on the same port), instead of replacing every synced file with that place's scripts. Pass `--allow-place-change` if it's intended.
- Fix: `azul config --path` prints only the path, without update notices or warnings.
- Fix: Packing no longer writes plugin scripts (`.plugin.luau`) as a second `.server.luau` file.
- Fix: Same-named plugin scripts in the same folder are no longer read back as ModuleScripts.

### Plugin

- New: The plugin connects to the `port` set in the place config. To use another one, pick "Use My Own" above the Connect button and run Azul with the same `--port`.
- Change: The Daemon's address moved above the Connect button and is saved per place. Your previous WebSocket URL stays the default for places without their own.
- Change: Simplified the plugin window. "Open Place Config" is now below the Connect button, and the other settings moved to their own page behind the gear button.
- Change: Rewrote the settings and notifications to be easier to understand (e.g. "Reload Sourcemap" is now "Resync Place").
- Change: The place config is loaded before connecting, and always syncs, even if the sync rules leave out `ServerStorage`.
- Change: Sync filters moved from the plugin settings to the place config (`ServerStorage.Azul.Config`), so everyone who syncs a place uses the same ones. If you customised yours, a window helps you move them the next time you connect.
  - Example: `sync = { services = { "Workspace", "Teams" }, excludedPaths = { "Workspace.Generated" }, excludedClasses = { "KeyframeSequence" } }`
  - Lists that aren't set use Azul's defaults.
- Change: Removed the service blacklist. To leave out a service, add it to `excludedPaths` (e.g. `"SoundService"`).
- Change: The plugin no longer connects if the place config has an error, instead of ignoring the config.
- Fix: Destructive builds and pushes no longer delete excluded instances (e.g. `KeyframeSequence`s), which packs don't contain and couldn't bring back. The parents they're in are kept too.
- Fix: Connecting no longer replaces the place config's ModuleScript, which closed it in the script editor.

## [2.7.0]

### Daemon

- Fix: `azul build` from a sourcemap that is missing or invalid (e.g. left with merge conflicts) now stops without touching Studio, instead of falling back to a filesystem build.
- Fix: Packed sourcemaps no longer store a `packedAt` timestamp, which made every pack differ and every merge between branches conflict.
- Fix: Packing writes properties and attributes in a stable order, so values like Terrain's `MaterialColors` no longer shuffle between packs.
- Fix: Sourcemaps, packs and builds order instances the same way on every machine, instead of depending on the system's locale.
- Fix: Scripts that only differ in line endings are no longer rewritten on connect, which made git show every script as modified after switching branches with `core.autocrlf` on. Rewritten scripts and packed sourcemaps keep their line endings, and Studio always gets LF.
- Fix: Packing leaves out where the Studio camera is looking, so moving around the editor no longer changes the packed sourcemap.
- Fix: `azul --help` and other quick commands no longer crash on exit on Windows with Node 25 after checking for updates.
- Fix: The warning for running Azul from inside the sync folder now shows up with the default `syncDir`, and no longer fires for folders that only start with its name (e.g. `syncthing`).
- Fix: `azul push` and `azul build` from a sourcemap now include script files that aren't in the sourcemap yet, instead of quietly leaving them out. Scripts whose file was deleted are no longer sent as empty scripts: they're left out, or sent as Folders if they have children.
- Fix: Packing orders same-named siblings by their contents, so they no longer swap places between packs.
- Change: Instance references in packed sourcemaps use IDs based on the instance (e.g. `ref-3fa9c1d2e4b7`) instead of a counter, so adding or removing one no longer changes unrelated ones. Existing packed sourcemaps change once the next time they're packed.
- Change: Same-named siblings in a packed sourcemap no longer follow Studio's order. Building into a place that already has them can mix up their contents, so use `azul build --destructive` there, which wipes the place first.
- Change: Packed 32-bit numbers are written in their shortest form (e.g. `0.95` instead of `0.949999988079071`). Existing packed sourcemaps change once the next time they're packed.

### Plugin

- Fix: Packing no longer collects `FormFactor`, which Roblox ignores when set from a script, so building and packing the default Baseplate no longer changes its packed sourcemap.
- Fix: Script edits made right after connecting are no longer missed.
- Fix: Pushing a source with an init script to a destination that doesn't exist yet no longer creates an extra Folder next to the script. (#97)
- Fix: Instances named after a service (e.g. a Folder named `Teams`) no longer make Studio create that service.
- Fix: Excluded parents now only exclude that exact path and what's inside it, instead of any path containing it (e.g. `ServerStorage.RecPluginsBackup`).
- Perf: Various performance improvements for large places.

## [2.6.0]

### Daemon

- Change: Azul now requires Node.js 22.12 or newer.
- New: Passing multiple files as the source in azul push (#88)
  - Example: `azul push -s Foo.luau Bar.luau ./things/Baz.luau -d ReplicatedStorage`
  - Supports nested files: if `Foo.luau` has a sibling `Foo/Child.luau`, it will appear as `Foo.Child` in Studio.
- New: Rewrote CLI argument parsing with [Commander](https://github.com/tj/commander.js).
  - Each command has its own help: `azul <command> --help`.
  - Unknown, misspelled or wrongly passed flags, are now errors instead of being silently ignored.
- New: `azul push` catches misspelled destination services (#89)
  - Wrong casing: `workspace` -> `Workspace`.
  - Misspellings: `Wokrspace` asks if you meant `Workspace`.
  - Unknown services ask for confirmation before pushing.
  - `--no-warn` skips the checks entirely.
- New: Tooling-friendly session information (e.g. project directory, place ID) is served by HTTP at `localhost:{your_port}`.
- New: `.plugin.luau` suffix for implicitly creating Scripts with `RunContext = Plugin` (#93)
  - Also works for Rojo Compatibility.
- Fix: `azul push --rojo` no longer creates a duplicate Folder when a destination segment is a script (e.g. `-d ReplicatedFirst.MyScript.Vendor`).
- Fix: `push` & `build` keep children under their pushed parent when a same-named instance of another class already exists (e.g. a Folder turned into a ModuleScript).
- Fix: Renaming a script and its children folder separately no longer creates a duplicate Folder in Studio.
- Fix: A script edited in the same poll window as its move keeps the new content instead of being overwritten by Studio.

### Plugin

- New: Notification for `push`ing and `build`ing instead of silently working in the background.
- Fix: Disconnecting during a build or push no longer interrupts the snapshot being applied.
- Fix: Correct references to `SourceSans.json` with `SourceSansPro.json`. (#87)
- Fix: Edits made in Studio right after a daemon patch are no longer ignored. Older pending edits no longer overwrite a newer file change.

## [2.5.0]

This minor release notably adds package files, making it easier to distribute libraries as Azul projects, and pack on exit, which keeps a packed sourcemap of your place up to date every time you disconnect. Packed sourcemaps are also much friendlier to Git, and builds & pushes now handle same-named siblings correctly, which fixes instances going missing in places with lots of identically named parts.

It is heavily recommended to **read the new documentation found below**, as it more thoroughly explains the new features and how to use them.

### Daemon

#### Package files

- New: Package files (`azul.package.json`) (closes #66)
  - Stores information about a package: `packageRoot` and an optional `fromSourcemap`, both relative to the package file.
  - `azul push -s` can take a package folder or the `azul.package.json` file itself.
  - Interactive `azul pack` can write a package file for you.
  - Pushing a folder of Azul packages will mount each package into its own container under the destination.

#### Packing

- New: Pack on exit, enabled with `packOnExit = { enabled = true, outputPath = "game.sourcemap.json" }` in the per-place config. (#82)
  - When disconnecting from Studio, packs the place into `outputPath` (defaults to `game.sourcemap.json`) before exiting.
  - Warns when Studio disconnects without packing.
  - Pressing Ctrl+C or the Disconnect button right after will one-time skip packing.
- Improves packed `sourcemap.json` files: (#83)
  - Now, `guid`s are only stored on instances that have references (e.g. a `Weld`'s `Part0` & `Part1`). Massively reduces noisy Git diffs & unnecessary merges.
  - Packing an unchanged place should produce the same file, besides `packedAt`.
  - Older packs still build as before.

#### Rojo Compatibility

- New: `azul pack --rojo` can generate a Rojo project (`default.project.jsonc`, or `--rojo-output`) from the packed sourcemap. (closes #69)
- New: Rojo Compatibility now handles `*.jsonc` files.

#### Build & Push

- Fix: `azul push` rejects pushing an entire sync directory (#80)
  - For mounting entire projects, use `azul build` instead.
- Fix: Pushing a folder that has a same-named sibling script now creates `<destination>.<Name>`, as pushing the script file does, instead of turning the destination itself into the script. (#81)
- Fix: `build` & `push` match scripts to their sourcemap entry by file path, so same-named sibling scripts keep their own properties, attributes & tags instead of all getting the first one's.
- Fix: Sourcemap indexes are cached per base directory, so `filePaths` no longer resolve against the wrong root. (#80)

#### Other

- Fix: Live sync applies `deleteOrphansOnConnect` & `debugMode` from the per-place config. (#82)
- Fix: Port `0` is honored instead of falling back to `8080`. (#80)

### Plugin

#### Per-place config

- New: The per-place config is typed with a `PlaceConfigTypes` module inside it, which the plugin keeps up to date. (#85)
  - Existing configs are untouched, but can opt into this by requiring `script.PlaceConfigTypes` & annotating the table the same way.
- New: Warns about unknown keys in the per-place config. (#85)

#### Same-named siblings

- Fix: Same-named siblings of different classes (i.e. a `Part` & a `WedgePart` both named "Part") are no longer matched to each other, which skipped creating one and gave its properties to the other. (fixes #56)
- Fix: Building or pushing same-named sibling scripts no longer destroys all but the last one.
- Fix: Pushes resolve each instance's parent from the snapshot, so children of same-named siblings (i.e. duplicated Models) stay under their own parent instead of all landing in the first one.
- Fix: Builds & pushes over existing same-named siblings reuse each one's own children instead of creating duplicates under all but the first.

#### DebugId matching

- Fix: Removes redundant DebugId matching from pushes with explicit destination. (#80)
- Fix: Builds no longer match instances by DebugId, which changes every session, so building from a sourcemap can't apply a node to an unrelated instance whose DebugId happens to match. (#83)

### Docs

#### New

- [Package Files](https://azul.ransomwave.games/advanced/package-files/)
- [Azul Packages](https://azul.ransomwave.games/advanced/package-management/#azul-packages)
- [Pack on exit](https://azul.ransomwave.games/advanced/place-daemon-config/#pack-on-exit)
- [Generating a Rojo project](https://azul.ransomwave.games/advanced/rojo-compatibility/#generating-a-rojo-project)

#### Updated

- [Per-place Daemon Configuration](https://azul.ransomwave.games/advanced/place-daemon-config/)
- [Commands](https://azul.ransomwave.games/commands/)
- [Distributing Code](https://azul.ransomwave.games/advanced/distributing-code/)
- [Rojo Compatibility](https://azul.ransomwave.games/advanced/rojo-compatibility/)

## [2.4.0]

### Daemon

- Performance: Coalesces sourcemap writes & empty directory cleanups.
  - A burst of changes now results in a single write instead of one per message.
- Performance: Skips writing scripts whose content didn't change.
  - Editors & luau-lsp no longer re-check files that weren't touched.
- `@self` require rewriting is now opt-in via the `rewriteSelfRequires` config option (resolves #78)
- Removes the `degit` dependency. The `rbx-dom-lua` vendor script now pulls from GitHub tarballs.

### Plugin

- Excludes descendants of `Players` from being processed.
  - These are runtime `Player` objects that can't be rebuilt, so only the service itself is kept.
- Fix: A single instance failing to apply (i.e. a protected `Name` write) no longer aborts the whole build. It's skipped with a warning instead.
- Improves WebSocket connection handling and cleanup logic
  - Connecting to the Daemon is now blazing fast when auto-connect is enabled.
- Updates `rbx-dom-lua` to latest.

## [2.3.0]

This minor release notably adds Solo playtest output streaming, letting you see your Studio console output directly in the Daemon terminal. It also brings a new notification system to the plugin, reminding you to sync Places you've synced before, and a few QOL improvements.

### Daemon

- Adds playtest output streaming (#72) (resolves #26)
  - Output from Studio is relayed to the Daemon terminal during a Solo playtest.
  - Warnings & errors keep their colors, and recognized stack trace locations are mapped to your synced files so you can `Ctrl+Click` on them.
- Rejects additional Studio connections while a session is already syncing with the Daemon. Previously, a second Studio session would take over and overwrite the first one's files. (fixes #74)
- Performance: File path collision checks now use a O(1) lookup map instead of scanning every tracked file.
- Fix: `build`, `push` & `pack` now wait for the WebSocket server to fully close before exiting.

### Plugin

- New: Notifications (resolves #75)
  - Pop-up notifications for important events: connecting, disconnecting, build/push results, version mismatches, Daemon errors & connection failures.
  - Optionally plays a sound when a notification appears.
- New: Sync Reminders (resolves #70)
  - When opening a Place you've previously synced, a notification reminds you to connect again
- New configs:
  - "Stream Console Output": Streams playtest output to the Daemon terminal. (Disabled by default.)
  - "Notifications" & "Notification Sounds"
  - "Sync Reminders"
- New: Slider UI component for some configurations.
- Shows a notification and stops auto-connecting when the Daemon is busy with another Studio session.
- Push messages now show the destination with `.` separators (e.g. `Workspace.Foo`) instead of `/`.
- Migrates the UI from `dervexhero/fusion-03-dev` to mainline Fusion 0.3 (`elttob/fusion`).
- Adds a `plugin:build` script for building the plugin in this repository.

## [2.2.0]

This release notably migrates the serialization format from Azul's own solution to the community standard `rbx-dom-lua`. While `"packVersion": 1` remains supported, it is heavily encouraged to re-run `azul pack` on your projects to take advantage of the new format.

Migrating to this standard format opens the door for many new exciting features, like generating Rojo Project files (#69), `.rbxm` building (#27) & more!

### Daemon

- Migrates serialization logic to `rbx-dom-lua` (resolves #65)
- Updates `packVersion` to `2`
- Rojo Compatibility:
  - Fixes `ignoreGlobPaths` pattern matching
  - Dedupes Rojo instances by path so class conflicts collapse
  - Adds Rojo `Ref` handling
  - Removes conversion of rbx-dom -> Azul format, as they now speak the same format
- Pack: Includes scripts when running `pack` as opposed to only editing the sourcemap (#73)

### Plugin

- Migrates serialization logic to `rbx-dom-lua`
- Fixes Websocket URL being hardcoded to `ws://localhost:8080` instead of pulling from `Config`
- Removes the need for an explicit `ws://` protocol prefix for the Websocket URL, however, a protocol can still be prepended if needed (i.e. `ws://`, `wss://`..)

## [2.1.0]

This minor release notably unifies the versioning system between the Daemon and Plugin (the plugin no longer tracks the Roblox Marketplace version). It also brings a few improvements to the Daemon interactive CLI and bug fixes.

### Daemon

- Adds version mismatch checks (resolves #63)
- CLI Rework: Remakes the interactive CLI interface to be much nicer & friendlier. (#64)
  - Adds a nice Sourcemap selector if more than one is present when using `build` or `push`
- Unifies the build and push interactive flows.
- Push: Properly handles Azul-style nesting (`Foo.luau` & `Foo/Bar.luau`) when the source is that file or folder.
  - For example, before, running `azul push -s Foo.luau -d Workspace` would only create `Foo`. Now, it properly creates the nested structure `Foo` + `Foo.Bar`.
- Fix: `@self` requires are rewritten according to the final Instance name instead of the raw filename.
- Build: Keeps sourcemap properties when falling back to filesystem.
- When version checking, caches the result for 1 hour instead of requesting NPM every time.

### Plugin

- New config: "Ignored ClassNames". Excludes all instances with that `ClassName` from being processed.
  - Note that this is implemented using `Instance.ClassName`. It doesn't respect inheritance like `:IsA` does. This is intended!
- Adds version mismatch checks.
- Updates links from legacy docs website (https://azul-docs.vercel.app) to new one (https://azul.ransomwave.games).

## [2.0.0]

_Plugin v46_

This major release adds live filesystem syncing _(a.k.a. true two-way sync)_. This feature is designed to solve the long-standing feature request of being able to manage your Studio tree directly from your filesystem. This includes creating, deleting, renaming, moving, changing types & nesting files (Scripts). It also attempts to keep any non-Script descendants during any filesystem action.

While this mechanism has been heavily tested by myself in real, production projects - bugs may still arise under edge-cases! If you find one, please [open an issue](https://github.com/Ransomwave/azul/issues).

If you wish this to be disabled and return to old behavior, you can disable `liveFsSync` through `azul config` (`liveFsSync.enabled`)

### Daemon

- Added true two-way syncing (filesystem changes replicate to Studio) (resolves #34)
- New command: `azul open-studio` (resolves #57)
  - Lets you easily open the Place associated with a sourcemap directly from the CLI.
- Pack command: Refactored to work more reliably, especially with the `-o` flag
- Push command: Automatically replaces `@self` requires with `./filename/` to prevent issues with local tooling (fixes #62)
- Upgrade Chokidar dependency to 5.0.0 (resolves #60)
- Upgrade TypeScript version to 7.0.2

### Plugin

- True two-way sync support
- Auto-open toggle (#58)
- Remove internal "Legacy UI"

### [Docs](https://azul.ransomwave.games/)

- Refactored the "Advanced Usage" section into separate pages.
- Added: [Distributing Code](https://azul.ransomwave.games/advanced/distributing-code/)
  - Good read if you want to distribute your projects effectively with Azul
- Updated: [Package Management](https://azul.ransomwave.games/advanced/package-management/)
  - Updated with recommendations on Package Managers.
- Updated: [Rojo Compatibility](https://azul.ransomwave.games/advanced/rojo-compatibility/)
  - Added a handy list of supported Rojo features

## [1.7.0]

_Plugin v45_

### Daemon

- Remove instances moved to excluded parents (#50)
- Rename GUID-suffixed scripts when name conflicts are resolved (#52)

### Plugin

- Setup per-instance listeners after successful handshake instead of every connection attempt
  - Fixes lag spikes when leaving AutoConnect on.
- Serializer: Serialize script-accessible properties that are still marked as `Serialized = false` (fixes #54)
  - Fixes an edge case where [`SerializationService`](https://create.roblox.com/docs/reference/engine/classes/SerializationService) marks the `Part0` & `Part1` of `WeldConstraint`s as `Serialized = false`, preventing `azul pack` from serializing it properly. This fix takes a preventive approach and opts to serialize every property that is script-accessible.
- `--destructive` builds: Skip `Terrain` instance instead of attempting to `Destroy`. (closes #53)
- Replace all Info-level `print`s with `LogService:Info` (blue output)

## [1.6.0]

_Plugin v44_

### Daemon

- Rojo Compatibility:
  - Add support for `*.model.json` instances (#44)
  - Fix "DataModel" being mistakingly spelled "Datamodel", which caused Azul to refuse to build some Rojo projects
- Add unit tests for the repository

### Plugin

- Add auto-connect option (#42)
  - This option runs in the background & keeps attempting to re-connect to the Daemon. This should help mitigate the manual friction of clicking "Connect" every time you want to perform an action.
- Migrate usage of `script.Source` to the new `ScriptEditorService` API. (#47)
  - This change finally allows Azul to behave nicely with Roblox Drafts, whereas before it was unable to see/edit them.

## [1.5.0]

_Plugin v43_

### Daemon

- Add "Handshake" protocol between Daemon <-> Plugin.
  - Azul is now both more reliable and more explicit when connecting to the Daemon. Previous behavior showed the Plugin as "Connected", but that could be misleading as it only meant a connection to the WebSocket instead of the Daemon. This has been remedied with a formal "handshake" both Daemon and Plugin must do before communicating.

### Plugin

- Add MeshPart support for 1:1 builds.
- Auto exclude non-JSON-encodable instances from outbound sync instead of failing silently (#37)
  - This fixes an edge-case where some users would get an obtuse error when trying to sync because their Workspace contained instances with weird names.
- Rojo Compatibility: Add support for JSON modules
- Redesign UI & UX.
- Miscellaneous small improvements.

## [1.4.0]

_Plugin v42_

### Daemon

- Add ability to push standalone files with `azul push`.
  - Files, like directories, can take properties from the sourcemap by passing `--from-sourcemap`.
- Rojo Compatibility improvements:
  - Fix bug where the Rojo Snapshot Builder would not parse the project JSON correctly, causing parts of the project to be missing. (traverses `$path` even when children are defined)
  - Disallow `build`ing Rojo project JSONs that are set up as Models (projects without a `className: "Datamodel"` under `$tree`). Attempting to build this kind of Rojo project will direct you to use `azul push` instead.
- Add automatic update check; warns if there's a new Daemon version available.
- Add new setting: `checkForUpdates: boolean`, enabled by default.
  - When `true`, it will check if your Daemon version is outdated through https://www.npmjs.com/.
- The `config.json` gets automatically populated with default values if they are not explicitly defined.
- Add prettier formatting for `azul --help`.
- Add color formatting for warn and error logs.

### Plugin

- Add button for opening/creating [per-place Daemon config](https://azul-docs.vercel.app/advanced-usage/#per-place-daemon-configuration).
- UI: Add [builder icons](https://kaan650.github.io/builder-icons/) to a few buttons.
- Multiple codebase improvements & refactorings.

### Documentation Improvements

- Updated the main `README.md` to clarify Azul's philosophy versus Rojo and Script Sync, with improved explanations and a more user-friendly comparison of workflows.
- Enhanced the `plugin/README.md` with clearer build instructions and an important note about current installation requirements.

## [1.3.5]

_Plugin v41_

### Daemon

- Add `--destructive` flag for `azul build`
  - Allows you to get clean builds from filesystem instead of manually clearing your place or using an empty one.
- Implement graceful shutdown when shutting down by CTRL+C
- Remove sourcemap question from interactive `build` menu if place config is used.
- Small fixes & QOL patches

### Plugin

- New field in per-place Daemon configuration: `fromSourcemap`
  ```
  fromSourcemap = "./sourcemap.json"
  ```
- Don't override previous DockWidget enabled state.
  - (the Plugin widget won't ignore if you closed it last session)
- More explicit error in WebSocket message processing.
- Fix: Building to "protected" containers (i.e. `StarterPlayer`).
- Fix: Azul should no longer try to write to non-script instances in certain edge cases.

## [1.3.4]

_Plugin v40_

### Daemon

- Remove legacy HTTP polling support
- Fix disambiguated script handling not appending the script type suffix (e.g. `.client.luau`)
- Disambiguated scripts no longer `push`/`build` with the GUID suffix included

### Plugin

- Fix possible memory leak by wrapping listener setup in pcall (#19)
- Display current version text (can be found at the bottom of settings)

## [1.3.3]

- Implemented source-matching between studio scripts and filesystem scripts for better anti-echo behavior (#23, by @Dvitash)

## [1.3.1]

### Daemon

- **1:1 hermetic builds**: `azul build` & `azul push` now support taking a `sourcemap.json` as input.
- `azul pack`: Fully serializes your Place inside a `sourcemap.json`. You can choose between serializing the entire Place or only Scripts & Descendants.
  - Supports serializing all Roblox data types.
  - Limitations: Terrain, `MeshPart.MeshId`, CSG Parts.
  ```diff
  {
    "name": "AzulSync",
    "className": "Script",
    "guid": "1058073",
    "filePaths": [
      "sync/ReplicatedFirst/AzulCompanionPlugin/Actor/AzulSync.server.luau"
    ],
  +  "properties": {
  +    "RunContext": {
  +      "__type": "EnumItem",
  +      "enumType": "RunContext",
  +      "name": "Plugin"
  +    }
  +  }
  }
  ```
- Add interactive mode to `azul build`, `azul push` & `azul pack` for better UX. Passing in flags (i.e. `--from-sourcemap`) allows to skip interactive steps.
- Published the Daemon as an NPM package. Install & Update in one command.
  ```ps1
  npm i azul-sync -g
  npm update -g azul-sync
  ```
- Remove manual install scripts

### Plugin

- Batch Script updates originating from Studio instead of sending each key individually
- Add configuration for Instance batching and Script batching debounces
- Save selected settings scope instead of always falling back to "Global"
- Add "Reload Sourcemap" button to allow for manually reloading the sourcemap
- Remove old "Clear Legacy GUIDs" button
- Several UI improvements

> Note: Support for `MeshPart.MeshId` is planned in the future.
