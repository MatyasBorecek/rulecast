# Security policy

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability reporting for this repository
(Security tab, "Report a vulnerability"). Include the version, your OS, and steps to reproduce.

You can expect an acknowledgement within a few days. This is a volunteer-run project: there is no formal SLA, but
confirmed issues are fixed and released as quickly as practical, with credit if you want it.

## Scope

rulecast writes files into repositories you point it at, and can fetch rule sources from git and npm. Of particular
interest:

- writes outside the target repo (path traversal, symlinks, reserved names);
- deleting or overwriting files rulecast does not own;
- command or argument injection through source specs (git URLs, npm specs) or config;
- leaking credentials from source specs into logs, manifests or error messages.

Out of scope: the content of rule files themselves (rulecast distributes what you give it), and vulnerabilities in
the AI tools that read the generated files.

## Supported versions

Only the latest release receives fixes.
