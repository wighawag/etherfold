---
'@etherfold/triggers': minor
'@etherfold/platform-nodejs-triggers': minor
---

An app's pages may have further origins than its website's: `pageOrigins` on `delegatedIdentityVerifier` (and on `RegistrationVerifier`) lists them, and that app's registration routes answer CORS for each beside its domain's. It is for a packaged app, whose page is at `http://127.0.0.1:<its fixed port>`. Each is named exactly as a browser sends it; anything else (a wildcard, a path, a trailing slash, a default port) is refused at start. The proof does not change: it must still be for the app's `domain`. Without `pageOrigins`, nothing changes.
