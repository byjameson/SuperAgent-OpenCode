// Project-local OpenCode v2 plugin bridge (verified loading path).
//
// Save this file as:
//   <your-project>/.opencode/plugins/superagent/index.ts
// and replace <REPO> with the absolute path (or a relative path from the plugin
// folder) to this repository.
//
// The bridge simply re-exports the repository adapter, so OpenCode loads the
// memory engine directly from source with no copy and no drift.
//
// Optional configuration (all via environment variables, no global config changes):
//   ADAPTIVE_MEMORY_DIR=<data dir>        default: ~/.superagent/engine (or $SUPERAGENT_DIR)
//   ADAPTIVE_MEMORY_CONFIG=<config.json>  default: <data dir>/config.json if present
//   ADAPTIVE_MEMORY_DEBUG=1               enable debug logging to stderr
export { default } from "<REPO>/src/adapters/opencode/index.ts";
