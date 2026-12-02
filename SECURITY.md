# Security policy

CosGallery is maintained in this repository by [Brilliant666](https://github.com/Brilliant666), with upstream Foldergram attribution and AGPL-3.0 preserved. No invented security mailbox or response-time guarantee is provided.

Report suspected vulnerabilities privately using GitHub's **Report a vulnerability** action if available. If private reporting is unavailable, contact the repository owner through an existing private channel to arrange a confidential report. Do not put credentials, personal paths, media lists, database copies or an exploitable private-instance link in public issues.

Maintained code is the current main branch; Node support is defined in package.json and checked by the Node 22/24 CI matrix. Draft candidates are not released or automatically approved for production.

## Security boundaries and remaining scope

The four H1 items originally deferred in PR42 are now accounted for as follows (aligned with `docs/governance-runtime.md`):

- **Implemented**: startup-configured 7-Zip executable path boundary (`LOCAL_INGEST_SEVEN_ZIP_PATH`), Host/Origin/Referer/CSRF/proxy boundary enforcement (`trust proxy: false`, `SERVER_ALLOWED_HOSTS`, `CSRF_TRUSTED_ORIGINS`), and the Vite development listener and file-exposure boundary (`docs/h1-development-boundary.md`).
- **Retained by design / out of scope**: administrator password protection remains an explicit local opt-in toggle under **Settings → Access** without forced first-run credential initialization; WAL/NORMAL SQLite journaling, public cloud deployment, and original-media backup are not enabled.

Recovery points contain sensitive application data/configuration and possibly private keys. They are not a backup of original media or protection against loss of the entire disk. Current-file redaction does not erase Git history; suspected exposed credentials require a separate scoped response rather than a force-push by default.
