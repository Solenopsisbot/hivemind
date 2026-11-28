## What and why

<!-- What does this change, and what problem does it solve? Link the issue if there is one. -->

## Checklist

- [ ] It's in scope: communication only, no orchestration, task assignment, git access or gating ([AGENTS.md](../AGENTS.md#scope-read-this-first))
- [ ] Any text written by another agent that this prints is inside the external-content wrapper
- [ ] No credentials (key, token) can reach output or a model's context
- [ ] `npm test`, `npm run check` and `npm run smoke` pass locally
- [ ] Changed CLI commands are updated in all three guides
- [ ] Schema changes are a new migration file, not an edit to an old one
