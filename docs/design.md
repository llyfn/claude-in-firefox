# Design

This document records how the add-on and its bridge fit together, and the reasons that the code can't show. The [README](../README.md) covers what users see.

## Processes

Three programs pass JSON messages to each other:

- **MCP server** (`host/src/mcp-server.js`). Each MCP client, such as a Claude Code session, starts its own. It picks a random session ID, connects to the native host on the first tool call, and reconnects on the next call after a drop. `browser_batch` runs here, and `file_upload` reads the local files here.
- **Native host** (`host/src/native-host.js`). Firefox starts it when the add-on loads. It listens on a Unix socket, or on a named pipe on Windows, and passes calls and results between the MCP servers and the add-on. Only one can listen at a time, so only one Firefox profile can run the add-on.
- **Add-on** (`extension/`). The background page checks that the session owns the tab, then does the work with WebExtension APIs and content scripts.

The add-on uses Manifest V2 because its persistent background page keeps the native messaging port and the session state alive. An event page would be unloaded while idle.

## Messages

Every message is JSON with a 4-byte little-endian length in front, which is also the framing Firefox uses for native messaging.

| From | To | Message |
|---|---|---|
| MCP server | native host | `hello { sessionId, nonce? }`, once per connection |
| native host | MCP server | `welcome { proof }`, on Windows only |
| MCP server | native host | `call { id, sessionId, tool, args }` |
| native host | add-on | `call { id, sessionId, tool, args }`, with the client number added to `id` |
| add-on | native host | `result { id, content, isError }`, which the native host passes back to that client |
| native host | add-on | `session_closed { sessionId }`, when a client disconnects |

Firefox rejects messages from a native host above 1 MiB. The native host splits larger ones into `part { msgId, index, total, data }` messages, and the add-on joins them again.

The add-on and the bridge update separately, so each release has to work with the previous version of the other half.

## Who can connect to the bridge

On macOS and Linux the socket sits in a folder that only the user can open. Both ends check its owner and permissions. Firefox and the MCP client start the two ends with different environments, so the path comes from the home folder in the password database, not from `HOME`.

Windows has no such folder permission for named pipes, and any local user can list pipe names. Another program could take the bridge's name while the native host is down and receive Claude's calls. To prevent that, the installer writes a random key to `pipe-key`. The MCP server sends a nonce in `hello`, the native host answers with an HMAC of it, and no call is sent until the answer checks out. [SECURITY.md](../SECURITY.md) describes the risk that remains.

## Sessions

A session may only touch tabs it owns. Firefox and Zen are both fully supported, so every change to sessions, windows or tab groups has to work in both.

- **Firefox:** the session owns its window and every tab in it. The tab group is only a label.
- **Zen:** Zen copies tabs into every normal window, so a separate window would contain the user's tabs. The session owns a tab group in the user's window instead.
- **Popups:** in both browsers, the session also owns popup windows opened from its tabs.

Firefox sets `openerTabId` only when the opener is in the same window. The opener of a popup window comes from `webNavigation.onCreatedNavigationTarget`. That event also fires when the user opens a link in a new window, so only windows of type `popup` join. Before Firefox 151, page popups are reported as `normal` and don't join.

Ownership is saved as window values through `browser.sessions`, which survive add-on reloads and Firefox restarts. In Zen the saved value includes the group ID. If no group has that ID, recovery looks for the group by title, so titles have to stay unique to a session. That is why they contain part of the session ID.

When a client disconnects, its session is forgotten and its tabs stay open.

## Stop

Only the user can press Stop or Resume. The bar ignores untrusted clicks, sits in a closed shadow root, and is skipped when Claude's clicks look for their target. No tool can resume a session.

Stop rejects the running call and all later ones. Work that has already started in the page can still finish, but its result is dropped.

## Input

Firefox has no equivalent of Chrome's `chrome.debugger`, so an add-on can't produce trusted input. Content scripts dispatch DOM events and imitate what the browser would do next: insert text, move focus, submit forms, scroll. The README lists what this can't do.

Before it dispatches input, the add-on checks that the tab is still on the host it was on when the call started.

## Screenshots

`tabs.captureTab` works on background tabs, so taking a screenshot never switches the user's tab. Images are scaled to fit the size limits for images sent to Claude. Coordinates from Claude refer to the latest full screenshot and are mapped back to CSS pixels.

## Logs

Console and network logs are recorded for every tab from the start, because messages can't be recovered after the fact. Each tab keeps up to 10,000 console messages and 1,000 requests, and each text is cut at 2,000 characters. Claude can only read the logs of tabs its session owns.

## Left out on purpose

- **A tool that runs JavaScript.** Mozilla's add-on policies don't allow running code received from outside the add-on.
- **Blocked sites and per-site permission prompts.** Claude Code's own permission settings are the only gate.
