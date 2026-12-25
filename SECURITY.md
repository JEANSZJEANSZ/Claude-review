# Security policy

## Report a problem in private

Please do not open a public issue for a security problem.

1. Open the [Security tab](https://github.com/JEANSZJEANSZ/Claude-reviewer/security) of this repository.
2. Choose **Report a vulnerability**.

Only the maintainers see the report. If the button is not there, open an issue that only asks for a private way to
get in touch, without any details.

Useful in a report: the version of Claude Reviewer, your system, the steps to reproduce it, and what can happen. Use an
invented test project. Do not send real secrets, private code or paths with your name.

## Supported versions

Fixes go into the newest release. Please update before you report.

## What matters here

Claude Reviewer writes to your project files (Undo and Restore), runs `node`, `git` and the Claude Code CLI, installs
hooks into Claude Code's settings and keeps copies of your files. Reports about any of these are welcome, for example:
writing outside the project folder, running a program that comes from the project, or sending data that
[docs/privacy.md](docs/privacy.md) does not name.
