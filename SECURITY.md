# Security Policy

## Supported Versions

| Version | Supported |
|---|---|
| `0.1.x` | Yes |

## Threat Model & Design Boundaries

`context-baton` is a zero-dependency local utility library for multi-agent CLI orchestration. By design, it:

- Executes no remote network requests and requires no API keys.
- Redacts common secret formats (API keys, Bearer tokens, JWTs, PEM private key blocks, URL-embedded credentials, and credential key/value pairs) before writing handoffs or metrics logs.
- Fails closed on unrecognized terminal output, unclosed Markdown code fences, invalid/reused PIDs, and lock contention.
- Never force-kills processes or bypasses host permission boundaries.

Note that regex-based secret redaction is defense-in-depth and cannot guarantee detection of arbitrary or custom secret formats. Always review handoff artifacts before sharing them externally.

## Reporting a Vulnerability

Please do not open a public issue for security vulnerabilities. Report vulnerabilities privately via GitHub Security Advisories at:

https://github.com/fatedawn/context-baton/security/advisories/new

Include a clear description, reproduction steps, and affected version/OS. We aim to acknowledge reports within 72 hours.
