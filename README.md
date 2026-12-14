# <span><img src="./docs/assets/logo.png" alt="Azul Logo" height="30"></span> Azul

Azul is a two-way synchronization tool between Roblox Studio and your local filesystem, with full Luau-LSP support for autocomplete & type checking.

**Azul's goal is simple: bridge the gap between professional tools like VSCode (or any other IDE) and Studio, without the complications & complexities of traditional sync tools like Rojo.**

_The name is a pun on Rojo (Spanish for "red"). Azul means "blue"!_

<a href="#quick-start"><b>Quick Start</b></a> — <a href="https://azul.ransomwave.games"><b>Documentation</b></a> — <a href="https://azul.ransomwave.games/why-azul/"><b>Why Azul?</b></a> — <a href="https://azul.ransomwave.games/discord"><b>Discord</b></a>

## Features

- 🔄 **Bi-directional sync**: Changes in Studio update files, and file edits update Studio.
- 🌳 **DataModel mirroring**: Instance hierarchy 1:1 mapped to folder structure.
- 🎯 **No manual config / required structure**: Works out of the box with new and existing Roblox Studio projects, regardless of structure.
- 🏗️ **[Build command](https://azul.ransomwave.games/getting-started/projects/#build-from-an-existing-local-project)**: Mount entire games from your local files with `azul build`.
- 📦 **[Push command](https://azul.ransomwave.games/commands/#azul-push)**: Selectively mount local files into Studio with `azul push`. Useful when importing external libraries or using package managers (e.g. Wally, pesde).
- 🏛️ **[Your whole game in Git](https://azul.ransomwave.games/commands/#azul-pack)**: `azul pack` serializes the full place, not just scripts, into plain JSON that merges like code, for clean, reproducible builds.
- 🖥️ **Console streaming**: View the Roblox Studio console directly in your terminal when you playtest, with tracebacks resolved to your local files.
- 🔴 **[Rojo compatibility](https://azul.ransomwave.games/advanced/rojo-compatibility/)**: Import Rojo projects with `--rojo`, or export your game or library as a Rojo project with `azul pack --rojo`.
- 🗺️ **Automatic sourcemap generation**: Generates a Rojo-compatible `sourcemap.json` so tools like Luau-LSP work out of the box.

## Philosophy

Azul treats **Studio as the source of truth**. The local filesystem mirrors what's in Studio, not the other way around.

In Unity, Unreal or Godot, scenes live on disk, but nobody writes them by hand: you build in the editor, write code in your IDE, and the engine handles the rest. Azul brings that conventional workflow to Roblox. You keep Studio's visual workflow for building your game, and still get the power of external tooling for your code.

## Why Azul?

Because Azul is as simple as it gets: run the `azul` command in your project folder, connect the companion plugin in Studio & start coding.

Compatible with projects both old and new, no more worrying about how to "Rojo-ify" your project. Your code is literally 1:1 mapped to what's in Studio.

### Why not use Rojo?

Rojo is the industry standard for a reason, but it's built on a specific premise: the filesystem must be the source of truth. Whether you use it fully or partially, you run into the same problems:

- **Fully Managed**: To keep everything on the filesystem, you have to define your entire game hierarchy in JSON or manage opaque `.rbxm` files. This turns a visual engine into a text-config chore.
- **Partially Managed**: Your local files and source control are left without a chunk of your project, leading to a fragmented workflow where you must manage your code and assets as separate entities.

No mainstream engine treats the filesystem as the single source of truth for the whole scene. Azul doesn't make you choose: author the hierarchy in Studio, and Azul mirrors all of it to disk.

### Why not use Script Sync?

- **Azul mirrors everything**: Script Sync can only sync specified folders and scripts. Azul mirrors the entire DataModel, with no folders to pick.
- **Building from filesystem**: Script Sync is a "live-only" link. Azul can mount entire games, packages or models from disk.
- **First-class package support**: `azul push` imports libraries from Wally or pesde without setting up sync roots for every package.
- **Rojo compatibility**: Azul reads and writes Rojo projects, and generates a Rojo-style sourcemap.
- **Zero commitment**: Azul requires no specific project structure. If you want to try another tool in the future, Azul won't get in your way.

> [!TIP]
> For a full comparison with Rojo, Script Sync and Argon, see **[Why Azul?](https://azul.ransomwave.games/why-azul/)** in the docs.

---

## Quick Start

1. Install Node.js from [nodejs.org](https://nodejs.org/).
2. Install Azul globally:
   ```bash
   npm install -g azul-sync
   ```
3. Install the [Azul Companion Plugin](https://create.roblox.com/store/asset/79510309341601/Azul-Companion-Plugin) from the Creator Store. If it doesn't show up in Studio, see [plugin troubleshooting](/plugin/README.md#troubleshooting).
4. Open an empty folder for your project in your IDE, and run this in its terminal:
   ```bash
   azul
   ```
5. In Roblox Studio, click **Connect** in the Azul plugin.
6. Start coding! For the best experience, check out the [Recommended Tools & Extensions](#recommended-tools--extensions).

To install from source, see [Installation](https://azul.ransomwave.games/getting-started/installation/#manual-install-from-source) in the docs.

## Recommended Tools & Extensions

### Luau-LSP

Use the [Luau Language Server extension](https://marketplace.visualstudio.com/items?itemName=JohnnyMorganz.luau-lsp) for [VSCode](https://code.visualstudio.com/). It reads the `sourcemap.json` generated by Azul to provide IntelliSense & type checking for your entire project.

Open your `User Settings (JSON)` from the command palette (`Ctrl+Shift+P` or `Cmd+Shift+P`) and set up luau-lsp like this:

```json
{
  "luau-lsp.sourcemap.enabled": true,
  "luau-lsp.sourcemap.autogenerate": false,
  "luau-lsp.sourcemap.sourcemapFile": "sourcemap.json"
}
```

Luau-LSP is also available for other editors like [IntelliJ](https://plugins.jetbrains.com/plugin/24957-luau) and [Neovim](https://github.com/lopi-py/luau-lsp.nvim), but setup may vary.

### Verde

[Verde](https://marketplace.visualstudio.com/items?itemName=Dvitash.verde) is a VSCode extension that mimics the Roblox Studio Explorer and Properties windows. It works great alongside Azul.

## Contributing

Contributions are welcome! Please open issues or pull requests on GitHub. I want to make Azul the best it can be for myself and anybody who wants to use it.

💸 If you found Azul helpful, consider [donating R$](https://www.roblox.com/games/128183961305496/Ransomwave-OSS-Donations)!
