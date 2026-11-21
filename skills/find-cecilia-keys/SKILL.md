---
name: find-cecilia-keys
description: Find and use Cecilia’s service API keys on her MacBook Neo or an Aomi feature devbox when a coding task needs a credential or reports a missing environment variable.
---

# Find Cecilia’s service API keys

Check for the variable in the process that will run the command. For example, `test -n "${ELEVEN_API_KEY:-}"` checks ElevenLabs without displaying its key. On the Mac, interactive zsh exports the configured keys at startup. Run `load-api-keys` there to refresh them.

The variable names and their 1Password references live in `~/.config/1password-terminal/api-keys.env`. List names with `cut -d= -f1 ~/.config/1password-terminal/api-keys.env`. Cecilia’s ElevenLabs variable is `ELEVEN_API_KEY`, stored in the Employee vault under the same item name.

For a process missing its key, select the matching reference and let 1Password resolve just that variable for the command. Replace `your-command` with the actual executable and arguments.

```sh
(
  ref=$(sed -n 's/^ELEVEN_API_KEY=//p' "$HOME/.config/1password-terminal/api-keys.env")
  test -n "$ref" || exit 1
  ELEVEN_API_KEY="$ref" op run -- your-command
)
```

On a feature devbox, use `devbox op run -- your-command` in the same example. Default `devbox sync <feature>` and `--env` refresh the reference map. The box’s own service account determines which references it can resolve. If access is denied, identify the variable and vault in your report and keep the credential on its authorized host. Keep resolved values out of chat, logs, and files.
