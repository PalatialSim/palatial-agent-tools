# Palatial

Create simulation-ready 3D assets and scenes from text, images, CAD or video, follow their progress, change them and download them for Isaac Sim or MuJoCo, from a conversation with your coding agent.

## Set up

Add the plugin in Claude Code:

```text
/plugin marketplace add PalatialSim/palatial-agent-tools
/plugin install palatial@palatial
```

Or in Codex:

```sh
codex plugin marketplace add PalatialSim/palatial-agent-tools
codex plugin add palatial@palatial
```

You need Node.js 22 or newer and a Palatial workspace API key. Save the key once in a terminal; input is hidden:

```sh
npx --yes https://github.com/PalatialSim/palatial-agent-tools/releases/latest/download/palatial-agent-tools.tgz login
```

Then start a new session and ask: "Check that Palatial is connected." The check is free and starts nothing.

To look at an asset, ask "Show me this asset in 3D." The preview is free and opens in the conversation in clients that display MCP Apps, such as the Claude and Codex desktop apps. While an asset is being built, it shows the progress, and the model as soon as its colors are ready.

Creating or changing assets uses tokens from your Palatial workspace. See the [guide](https://docs.palatial.cloud/integrations/codex-claude-code/).

## What it runs, sends and stores

- **Runs:** one local MCP server, `dist/palatial-agent.mjs`, started by your client with Node.js. It is built from the source in this repository. The plugin has no hooks.
- **Sends:** your requests, and only the files you name in them, to the Palatial API at `dashboard.palatial.cloud`, with your API key. Generation runs on Palatial's servers. Large files and downloads go directly to Palatial's file storage.
- **Shows:** the 3D preview, a page inside the plugin that your client displays in a sandbox. The page loads one script, Palatial's 3D viewer, from the Palatial site and has no other network access. It never receives your API key and it uses only the two read-only tools that read its model and the progress of its build. Every other tool is marked as not for pages, which is for your client to enforce; the MCP server downloads the model and hands it over. Previewed models stay in memory for about ten minutes and are not saved.
- **Stores on your computer:** the API key in `~/.config/palatial-agent/credentials.json`, readable only by you; request and download receipts in `~/.local/state/palatial-agent/`; and the files you download, in the folder you choose.
- **Reads:** `PALATIAL_API_KEY`, if you set it, instead of the saved key.

## Privacy

Palatial's handling of the data it receives, including what it collects, how it is used and shared, and how long it is kept, is described in the [privacy policy](https://palatial.cloud/privacy-policy). The [terms of service](https://palatial.cloud/terms-of-use) apply. For questions or deletion requests, write to info@palatial.cloud.

To remove local data, uninstall the plugin and delete the two folders above.
