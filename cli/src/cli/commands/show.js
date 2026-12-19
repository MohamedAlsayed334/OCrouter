/**
 * `ocrouter show` — print the OCrouter settings currently written in
 * OpenCode's LOCAL config: base URL, (masked) API key and models.
 *
 * Read-only and offline: never contacts a server and never prints a full key.
 */

const { TOOLS } = require("./connectTools");
const { __test__: { maskKey } } = require("./connect");

const HELP = `
Usage: ocrouter show [options]

Show the OCrouter settings OpenCode on THIS machine is currently using.
Read-only: reads local config files, contacts no server.

  ocrouter show

Options:
  --json           Machine-readable output (API key still masked)
  -h, --help       Show this help
`;

function parseArgs(argv) {
  const opts = { json: false, help: false };
  for (const a of argv) {
    if (a === "--json") opts.json = true;
    else if (a === "-h" || a === "--help") opts.help = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

// Normalise one tool's show() output into a printable, key-safe record.
async function inspect(tool) {
  const record = { id: tool.id, name: tool.name, files: tool.paths() };
  try {
    const s = await tool.show();
    record.configured = !!(s.baseUrl || s.apiKey || Object.keys(s.models || {}).length);
    record.baseUrl = s.baseUrl || null;
    record.apiKey = s.apiKey ? maskKey(s.apiKey) : null;
    record.models = s.models || {};
    if (typeof s.active === "boolean") record.active = s.active;
  } catch (err) {
    record.error = err.message;
  }
  return record;
}

function printRecord(r) {
  if (r.error) {
    console.log(`❌ ${r.name}: ${r.error}`);
    return;
  }
  if (!r.configured) {
    console.log(`• ${r.name}: not configured for OCrouter (${r.files[0]})`);
    return;
  }
  const inactive = r.active === false ? "  \x1b[33m(OCrouter present but not the active provider)\x1b[0m" : "";
  console.log(`✅ ${r.name}${inactive}`);
  console.log(`   File:     ${r.files.join(", ")}`);
  console.log(`   Base URL: ${r.baseUrl || "(none)"}`);
  console.log(`   API key:  ${r.apiKey || "(none)"}`);
  const entries = Object.entries(r.models);
  if (!entries.length) console.log("   Models:   (none set — the tool's own default applies)");
  else {
    const width = Math.max(...entries.map(([k]) => k.length));
    console.log("   Models:");
    for (const [k, v] of entries) console.log(`     ${k.padEnd(width)}  ${v}`);
  }
}

async function run(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(HELP);
    return 0;
  }

  const records = [];
  for (const tool of TOOLS) records.push(await inspect(tool));

  if (opts.json) console.log(JSON.stringify(records, null, 2));
  else records.forEach(printRecord);

  return records.some((r) => r.error) ? 1 : 0;
}

module.exports = { run, __test__: { parseArgs, inspect } };
