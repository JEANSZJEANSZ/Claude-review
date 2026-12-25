# Contributing

Bug reports and pull requests are welcome. For a bigger change, open an issue first, so that we can agree on it.

## Build and test

You need Node.js 24 (the version CI uses; the npm of Node 20 and 22 rejects `package-lock.json`), git and VS Code 1.90
or newer.

```sh
npm ci                                # install
npm run build                         # bundle src/ into dist/
npx tsc --noEmit -p tsconfig.json     # type check
npm test                              # unit tests
npm run test:int                      # tests in a real VS Code window (downloads VS Code once)
npm run package                       # make claude-reviewer-<version>.vsix
node scripts/notices.mjs              # after a dependency changes: update THIRD-PARTY-NOTICES.md
```

CI runs the type check and both test sets on Windows, Linux and macOS.

## Tests must not touch your own data

Tests use temporary folders. Set `CLAUDE_REVIEW_HOME` to a temporary folder in every test that stores something, and
pass temporary paths for anything that reads or writes Claude Code settings. A test must never read or write your real
`~/.claude-review`, `~/.claude` or a real project.

## How we work

- Start a behaviour change with a test that fails.
- Undo and Restore write into people's files. When you are not sure that an action is safe, do less and say so.
- The hook must never make a Claude Code call fail.
- Data that an older version stored must stay readable. See [docs/storage-format.md](docs/storage-format.md).
- Messages for users are short, plain English and say what to do.

## The repository is public

Everything you push can be read by anyone. Never add: private or company data, the names or code of other projects,
email addresses, user names, or absolute paths from your machine. Use invented names in tests and examples, such as
`demo-workspace`.

Security problems: see [SECURITY.md](SECURITY.md), not a public issue.
