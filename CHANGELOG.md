# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-13

### Added
- Live MIDI CC slider console for hosts and guests using Web MIDI and WebSocket relay synchronization.
- Guest voice clip recorder encoding 16-bit 44.1 kHz mono `.wav` clips with optional Ableton folder sync via the File System Access API.
- Host controls including guest page pause/kill switch, mic toggle, and safe CC presets.
- Configurable settings via `config.env` (`config.example.env`) and one-command Debian/Ubuntu installer (`deploy/install.sh`) with `systemd`, `nginx`, IPv4/IPv6, and Let's Encrypt TLS support.
- Relay hardening: host tokens carried via WebSocket subprotocol and `X-Host-Token` header, per-clip download keys, room code reservation claims, idle keepalive pings, and global `MAX_TOTAL_CLIP_MB` + systemd `MemoryMax` ceilings.
- MIT license, unified `streamlivejam` package/deployment naming, and open-source community documentation (`CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, GitHub templates, and Dependabot config).
