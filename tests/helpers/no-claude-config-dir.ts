// Imported for its side effect by test files that put Claude's files under `<home>/.claude`: perc reads
// `CLAUDE_CONFIG_DIR` first, so one set in the shell running the tests would send it elsewhere. Each test file
// runs in its own process, so clearing it here touches no other file. Tests that set it restore it themselves.
delete process.env['CLAUDE_CONFIG_DIR'];
