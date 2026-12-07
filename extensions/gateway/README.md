# gateway

Registers existing pi model providers against one or more configurable internal gateways. The extension does not define model catalogs: pi's models for each provider remain authoritative, while this extension supplies only the provider URL and auth settings.

## Configuration

Create `~/.pi/agent/gateway.json` (the standard `PI_CODING_AGENT_DIR` override is honored):

```json
{
  "headers": {
    "x-organization": "example"
  },
  "gateways": {
    "acme": {
      "url": "https://acme.example",
      "key-command": "credential-helper acme-token"
    },
    "acme-b": {
      "url": "https://acme-b.example",
      "key-command": "credential-helper acme-b-token",
      "headers": { "x-gateway": "acme-b" }
    }
  },
  "providers": [
    {
      "provider": "anthropic",
      "baseUrl": "$acme",
      "authHeader": "true",
      "headers": { "provider": "anthropic" }
    },
    {
      "provider": "google",
      "baseUrl": "$acme-b/v1beta",
      "authHeader": "false",
      "headers": { "provider": "google" }
    }
  ]
}
```

- `gateways` maps a name (letters, digits, `.`, `_`, `-`) to a gateway `url`, its `key-command`, and optional `headers`.
- Each provider's `baseUrl` must start with `$NAME`, naming the gateway that serves it. `$NAME` is replaced with that gateway's `url`; the rest of the string is appended (e.g. `$acme-b/v1`).
- `key-command` is given to pi as its native `!command` API-key value for every provider routed through that gateway. It runs when pi resolves provider auth; print only the key on stdout. The extension never executes or stores the returned key itself.
- Headers are layered: top-level `headers` (common to all providers), then the gateway's `headers`, then the provider's `headers`. Later layers replace earlier values for the same key.
- `authHeader` accepts JSON booleans or the quoted strings `"true"`/`"false"`; it becomes pi's boolean `authHeader` setting.
- `providers` must identify providers whose models are already known to pi. Each provider may appear only once. No `models` property is registered or written to `models.json`.

The extension does nothing when the file is absent. Invalid configuration is reported as a session warning. Changes are picked up when the extension is reloaded.
