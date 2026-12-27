# Third-Party Notices

This project includes vendored copies of the following third-party open-source components. Their original licenses and notices are preserved in their respective directories.

## 1. `vendor/maitian-publisher`

- **Upstream**: `mdldm-maitian-publisher` — https://github.com/CzzzzzzJ/mdldm-maitian-publisher
- **Author**: `CzzzzzzJ`
- **License**: Apache License 2.0 (`vendor/maitian-publisher/LICENSE`)
- **Modifications & Integrity**: See `vendor/maitian-publisher/NOTICE.md` for the complete list of local modifications and `vendor/maitian-publisher/MANIFEST.json` for SHA-256 checksums verified by `server/browser/vendor-guard.mjs`.

## 2. `vendor/zhihu-md-importer`

- **Upstream**: `zhihu-md-importer` — https://github.com/wangsen2020/zhihu-md-importer
- **Author**: `wangsen2020`
- **License**: MIT License (`vendor/zhihu-md-importer/LICENSE`)
- **Copyright**: Copyright (c) 2026 wangsen2020
- **Usage**: Markdown-to-HTML conversion for article formatting (`vendor/zhihu-md-importer/md2html.js`).

## Runtime Dependencies

Frontend build and UI dependencies (`react`, `react-dom`, `vite`, `@vitejs/plugin-react`) are declared in `package.json` and installed via npm under their respective open-source licenses. The backend runs on Node.js built-in modules (`node:http`, `node:sqlite`, `node:crypto`, `node:child_process`, `node:fs`) with zero external backend npm dependencies.
