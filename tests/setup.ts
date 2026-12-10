// Preloaded before every test file (bunfig.toml): tests never read or refresh the real long-history results in data/.
// A test that needs a verdict supplies one with setDeepEvidenceOverride.
process.env.AXON_DEEP_FILE = '/nonexistent/axon-test-deep-evidence.json';
process.env.AXON_HISTORY_DB = '/nonexistent/axon-test-history.db';
process.env.AXON_DEEP_REFRESH = 'off';
