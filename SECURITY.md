# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Tomia, please do **not** open a public issue. Instead, report it privately via [GitHub Security Advisories](https://github.com/Na-Feng/tomia/security/advisories/new).

Please include:
- Affected version (`tomia --version` or desktop version) and OS
- Minimal reproduction steps or proof of concept
- Potential impact

## Security Baseline

- **Loopback by default**: Tomia Web Console and MCP gateway bind to `127.0.0.1` by default and require a high-entropy access token.
- **Remote exposure**: Prefer SSH port forwarding (built into the Desktop client) over exposing HTTP directly. If exposing behind a reverse proxy, always use HTTPS, configure `TOMIA_WEB_ALLOWED_HOSTS`, and set a strong random `TOMIA_WEB_TOKEN` (at least 24 non-whitespace ASCII characters).
- **Local secrets & credentials**: Provider API keys are stored separately with `0600` permissions under `.tomia/runtime/` and redacted from logs; Desktop remote tokens are encrypted via the OS keychain (`safeStorage`).
- **Workspace boundaries**: Interactive sessions enforce path validation and block system/credential directories; read-only modes (`plan`, reviewer roles) enforce permission restrictions at both adapter and gate layers.
- **Third-party engine compliance**: Before enabling unattended automation, verify the terms of service and billing rules of your configured model providers and CLI engines.
