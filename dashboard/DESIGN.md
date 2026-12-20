# Phone Pully Dashboard Design System

Calm Utility Control Console following the anti-slop UI baseline (`ENERGY 1 / RHYTHM 2 / MOTION 1`).

## Tokens

- **Light theme** (`:root`):
  - `--bg`: `#f7f6f3`
  - `--surface`: `#ffffff`
  - `--subtle`: `#f5f4f0`
  - `--border`: `#e7e5df`
  - `--text`: `#252720`
  - `--muted`: `#6d716a`
  - `--accent`: `#276c56`
  - `--accent-strong`: `#1f5c48`
  - `--accent-soft`: `#e8f1eb`
  - `--danger`: `#a52d25`
  - `--danger-soft`: `#fbefec`
- **Dark theme** (`:root[data-theme='dark']`):
  - `--bg`: `#111412`
  - `--surface`: `#1a1e1b`
  - `--subtle`: `#252a26`
  - `--border`: `#343b35`
  - `--text`: `#f0f2ed`
  - `--muted`: `#aab2a9`
  - `--accent`: `#83c5a4`
  - `--accent-strong`: `#a1d8b9`
  - `--accent-soft`: `#263b30`
  - `--danger`: `#fa9a90`
  - `--danger-soft`: `#472a27`

## Typography & Layout

- Font: `Plus Jakarta Sans`, `system-ui`, `sans-serif`.
- Numeric tables and metrics use `font-variant-numeric: tabular-nums`.
- Single collapsible sidebar shell (`238px` expanded / `72px` collapsed) with mobile drawer below `760px`.
- Respects `prefers-reduced-motion: reduce`.
