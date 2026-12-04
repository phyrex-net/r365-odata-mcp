# Security

This plugin is **read-only**. Every request it makes to Restaurant365 is an HTTP `GET`. It cannot create, edit, approve, or delete R365 data.

## Credentials

The server reads `R365_USERNAME` and `R365_PASSWORD` from the process environment. Alternatively, it reads a JSON file at `R365_CREDENTIALS_FILE` (the Agent Plugin `mcp.json` points this at `${PLUGIN_DATA}/credentials.json`):

```json
{ "username": "yourdomain\\apiuser", "password": "..." }
```

Create that file yourself (`chmod 600`). It is git-ignored. Do not commit it, paste it into chat, or put the password in a shared `mcp.json`.

- Passwords are never logged, echoed, or included in MCP tool results.
- Credentials are sent only to `https://odata.restaurant365.net` (or a loopback URL in tests). `@odata.nextLink` values on other hosts are refused. `R365_ODATA_BASE_URL` accepts only that host or loopback.
- Prefer a dedicated R365 connector user with the Accounting Clerk or Full Access role, not a personal login. Per-user logins only see that user's Location Access.
- Client config files often support environment-variable interpolation. Use that instead of writing the password into the file.

## Reporting a vulnerability

Do not open a public issue for security reports. Once the GitHub repository is published, use GitHub's private vulnerability reporting on that repo, or email the maintainer listed in `package.json`. (The repository URL is still a TODO until launch.)
