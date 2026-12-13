# Security Policy

## Supported Versions

Security updates are applied to the `main` branch (`0.1.x`).

| Version | Supported |
|---|---|
| `main` (`0.1.x`) | Yes |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues or pull requests.

Instead, report them privately using GitHub Security Advisories:

https://github.com/Cyrus-Malekani/streamlivejam/security/advisories/new

Include as much detail as possible to reproduce the issue (affected component, steps, configuration, and impact). You should receive an initial response acknowledging the report, and we will coordinate disclosure once a fix is ready.

## Security Model & Deployment Notes

- **Host authentication:** Host tokens are sent in the WebSocket subprotocol (`token.<hex>`) and the `X-Host-Token` request header rather than query parameters, keeping tokens out of URLs and server/proxy logs.
- **Clip access:** Stored voice clip playback and download URLs carry a random per-clip key delivered only to connected hosts.
- **In-memory state:** Rooms, room code ownership claims, and uploaded `.wav` clips live in relay memory only and are bounded by `MAX_ROOMS`, `MAX_PEERS`, `MAX_CLIPS`, `MAX_CLIP_SECONDS`, and `MAX_TOTAL_CLIP_MB` (plus `MemoryMax` on the systemd service).
- **Open room creation:** By design, anyone who can reach a public relay can create a room up to the configured limits. Keep limits conservative on small hosts or front the relay with access controls if needed.
- **Transport security:** Always deploy behind HTTPS/WSS in production; browsers block Web MIDI and microphone access on insecure origins outside localhost.
