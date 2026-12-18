# Releasing

1. Merge pull requests with Conventional Commit titles. `fix:` makes a patch release, `feat:` a minor one.
2. Release Please keeps one release pull request open with the next version and changelog.
3. Merge that pull request to publish. The `Release` workflow tests the tag, then updates the GitHub release, npm and the MCP registry.

npm accepts the package through [trusted publishing](https://docs.npmjs.com/trusted-publishers), so there is no npm token to store or renew. The trusted publisher is repository `gigaverse-app/tapin-mcp`, workflow `release.yaml`, environment `npm`. If publishing fails, fix the cause and rerun the failed jobs, or run the `Release` workflow with the existing tag.
