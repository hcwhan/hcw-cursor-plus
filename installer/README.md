# @hcwhan/cursor-plus

cursor-plus BYOK Installer — Bring Your Own Key for Cursor IDE.

## Install

```bash
npx @hcwhan/cursor-plus install
```

## Uninstall

```bash
npx @hcwhan/cursor-plus uninstall
```

## Status

```bash
npx @hcwhan/cursor-plus status
```

## Check

```bash
npx @hcwhan/cursor-plus check
```

## Local Agent Mode

```bash
npx @hcwhan/cursor-plus local-mode
npx @hcwhan/cursor-plus local-mode-off
```

`install` creates a pristine snapshot under `~/.cursor-plus/install-backup/<version> - <commit>/`; `uninstall` restores from it and keeps the snapshot.

Fully quit Cursor before installing or uninstalling.
