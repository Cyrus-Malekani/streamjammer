# Contributing to streamlivejam

Thanks for your interest in contributing to **streamlivejam**!

By participating in this project, you agree to abide by our [Code of Conduct](CODE_OF_CONDUCT.md).

## Development Setup

Requirements:

- **Node.js 20.12+** (Node 22+ is used in CI and required by the deploy verification scripts)
- For live host MIDI output testing: Chrome, Edge, or Brave with a virtual MIDI port (IAC Driver on macOS, loopMIDI on Windows, or `snd-virmidi` / JACK on Linux)

Install dependencies for both the frontend and the relay server:

```bash
npm ci
npm ci --prefix server
```

Run the relay and the Vite dev server in separate terminals:

```bash
npm start --prefix server   # relay on 127.0.0.1:8787
npm run dev                 # app on http://localhost:5173
```

Optional: copy `config.example.env` to `config.env` to test custom configuration values locally. Never commit `config.env`.

## Repository Layout

- `src/` — TypeScript frontend (host/guest UI, Web MIDI controller, WAV voice recorder, WebSocket relay client)
- `server/` — Node.js + `ws` WebSocket and HTTP clip relay server (`relay.mjs`, `config.mjs`, `start.mjs`)
- `deploy/` — Debian/Ubuntu `systemd` + `nginx` installer (`install.sh`) and smoke/idle verification scripts (`smoke.mjs`, `idle.mjs`)
- `.github/workflows/ci.yml` — CI workflow running Vitest, `tsc` + Vite build, and a full Linux installation check

## Running Tests & Build

```bash
npm test          # Vitest test suite (client + relay)
npm run build     # TypeScript check + Vite production build
```

If you modify `deploy/install.sh`, verify shell syntax with `bash -n deploy/install.sh` (and `shellcheck` if installed). GitHub Actions will also run the full install, IPv4/IPv6 check, smoke test, memory ceiling check, and idle connection test on Ubuntu.

## Pull Request Guidelines

- Keep changes focused and well-scoped; open an issue first to discuss large behavioral or architectural changes.
- Add or update unit/integration tests when fixing bugs or adding features.
- Follow the formatting rules in [`.editorconfig`](.editorconfig) (UTF-8, LF, 2-space indentation).
- Update [`config.example.env`](config.example.env) and [`README.md`](README.md) whenever adding, removing, or changing configuration options or defaults.
- Ensure `npm test` and `npm run build` pass before requesting review.

## Security Issues

Do **not** open a public issue or pull request for security vulnerabilities. See [`SECURITY.md`](SECURITY.md) for private reporting instructions.
