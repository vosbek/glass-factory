# Glass Factory

A faithful [Open Factory Spec](https://github.com/warpdotdev/open-factory-spec) runtime on AWS, with a shared surface that shows how a factory works.

Design: [docs/design](docs/design/2026-12-11-glass-factory-design.md).

To install it on your own AWS sandbox: [docs/start-here.md](docs/start-here.md).

Pocket City, the tree that draws a place and stops at a review gate, and its safety rules and licence: [docs/pocket-city.md](docs/pocket-city.md).

## Development

Node 22 or newer.

```
npm install
npm test            # vitest, all packages and tools
npm run typecheck   # tsc -b
npm run gf -- help  # the gf CLI
npm run build -w @glass-factory/surface-app && npm run surface:demo  # the shared surface, on this machine: docs/surface.md
```

Before your first push, install the pre-push hook. It stops a push that would publish a forbidden name (see [docs/conformance.md](docs/conformance.md)):

```
git config core.hooksPath tools/hooks
```
