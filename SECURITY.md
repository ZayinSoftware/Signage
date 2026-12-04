# Security policy

> **Signage is a pre-release module for Ekklesia, under active development.** It is not yet ready for general production deployment. Security reports are welcome and taken seriously, but no version is supported for production use yet.

## Reporting a vulnerability

**Please do not open a public issue, discussion or pull request for a vulnerability.**

Report it privately through GitHub: on this repository, open **Security → Report a vulnerability** (GitHub's private vulnerability reporting). Only the maintainers can see the report.

Please include:
- what you found and where (file, endpoint, configuration);
- how to reproduce it, step by step;
- the impact as you understand it;
- the version or commit you tested.

Please don't include real personal data, credentials or production church data in a report.

## What happens next

- **Acknowledgement:** we aim to acknowledge a report within **7 days**. This is a small, volunteer-maintained project.
- **The fix:** we work on it in a private security advisory, and may invite you to collaborate there.
- **Disclosure:**
  - we coordinate disclosure with you;
  - when a fix is released, we publish the advisory with credit, unless you prefer not to be named;
  - please allow us **90 days** before public disclosure, or less once a fix is released.

## Scope

**In scope:** this repository's code and its published Module Packages and releases: the Signage
server, its Dashboard pages, and its display artifact. Ekklesia itself, and the `@ekklesia/*` packages,
have their own policy in the Ekklesia repository.

**Out of scope:**
- installations operated by others;
- third-party modules;
- findings that need physical access to a server or a compromised administrator account;
- denial of service by sheer traffic volume;
- reports produced only by automated scanners, without a demonstrated impact.

## Safe harbor

We won't pursue research done in good faith that:
- respects this policy;
- avoids privacy violations, data destruction and service disruption;
- tests only against installations you own or are authorized to test.
