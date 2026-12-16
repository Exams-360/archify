import fs from 'node:fs';
import path from 'node:path';
import { classifyRole, lineCount, listFiles, snapshotTree } from '../shared/files.mjs';
import { matcher } from '../shared/glob.mjs';
import { describeRepository } from '../shared/git.mjs';
import { fail } from '../shared/diagnostics.mjs';
import { schemaErrors } from '../../schemas/index.mjs';
import { factsSnapshotId } from '../../lib/snapshot.mjs';

export const id = 'csharp';
// Extraction logic revision; see extract/ts/index.mjs and docs/TECH-GUIDE.md.
export const REVISION = 1;
// The export carries compiler-resolved reference start positions only, so no
// call sites are recorded and this model establishes no call coverage.
export const CALL_MODEL = 'csharp-roslyn-v1';
export const detect = (root, config, files = listFiles(root, config)) => files.some(file => file.endsWith('.cs'));
export const countSources = (root, config, files = listFiles(root, config)) => files.filter(file => file.endsWith('.cs')).length;

const EXPORT_SCHEMA = 'csharp/v1';
// The xUnit/NUnit/MSTest convention: test code lives in a <Project>.Tests
// project directory, the C# analogue of Go's _test.go suffix.
const TESTS_DIRECTORY = /(?:^|\/)[^/]+\.Tests(?=\/)/;
const SOURCE_LOCATION = /^L(\d+):C\d+$/;
// One import item per distinct reference line, capped per file pair: the
// module graph keeps five evidence samples per edge, and a full reference
// census would grow the facts without changing any module-level conclusion.
const EVIDENCE_LINES = 5;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const EXPORT_DOC = 'modules/code-analysis/docs/C_SHARP.md';
const CHUNK = 4 * 1024 * 1024;

export function extract(root, config, { onCapture } = {}) {
  const scope = config.csharp;
  const isScope = scope !== null && typeof scope === 'object' && !Array.isArray(scope);
  if (!isScope || Object.keys(scope).some(key => key !== 'exports')
    || !Array.isArray(scope.exports) || !scope.exports.length
    || !scope.exports.every(file => typeof file === 'string' && file !== '' && !path.isAbsolute(file) && !file.split('/').includes('..'))) {
    fail('extract/csharp-config-invalid', 'C# analysis requires csharp.exports: an array of repository-relative graphify-csharp export files.', {
      subject: { option: 'config.csharp' }, supportedFixes: [`list the graphify-csharp export JSON files to analyze, as documented in ${EXPORT_DOC}`],
    });
  }
  const include = matcher(config.include);
  const exclude = matcher(config.exclude || []);
  const excludedThrough = file => file.split('/').slice(0, -1).some((_, index, parts) => exclude(`${parts.slice(0, index + 1).join('/')}/`));
  // Project markers vary by name (.csproj), so one inventory walk selects the
  // captured sources and the marker list together, like the Go adapter.
  const tree = snapshotTree(root, file => file.endsWith('.cs') && include(file) && !exclude(file) && !excludedThrough(file));
  const files = [...tree.contents].map(([file, bytes]) => {
    const sourceText = bytes.toString('utf8');
    return { path: file, sourceText, loc: lineCount(sourceText), role: TESTS_DIRECTORY.test(file) ? 'test' : classifyRole(file, config.roles) };
  });
  const packageMarkers = tree.names
    .filter(file => file.endsWith('.csproj') && !exclude(file) && !excludedThrough(file))
    .sort(compare);

  const analyzed = new Set(tree.contents.keys());
  // Node identities accumulate across every listed export: an edge may target
  // a symbol another export declared, so a per-export map would invent
  // external dependencies that the compiler already resolved.
  const nodes = new Map();
  const symbols = [];
  const seenSymbols = new Set();
  const pairs = new Map();
  const externalPairs = new Map();
  const unresolved = { external: 0, outside: 0, unknown: 0, opaque: 0 };
  for (const relative of scope.exports) {
    const contract = readExport(root, relative, {
      onNode(element) {
        const location = SOURCE_LOCATION.exec(element.source_location ?? '');
        nodes.set(element.id, {
          file: element.source_file, label: element.label,
          line: location ? Number(location[1]) : null, inScope: analyzed.has(element.source_file),
        });
        // Type declarations are a file's namespace-level bindings; members,
        // parameters and locals are represented only through reference edges.
        if (element.properties?.node_kind === 'type' && analyzed.has(element.source_file) && location) {
          const name = element.label.slice(element.label.lastIndexOf('.') + 1);
          const key = `${element.source_file}\u0000${element.label}`;
          if (name && !seenSymbols.has(key)) {
            seenSymbols.add(key);
            symbols.push({ file: element.source_file, name, kind: 'class', line: Number(location[1]) });
          }
        }
      },
      onEdge(element) {
        if (typeof element.source_file !== 'string' || !analyzed.has(element.source_file)) return;
        const location = SOURCE_LOCATION.exec(element.source_location ?? '');
        if (!location) return;
        const line = Number(location[1]);
        const target = nodes.get(element.target);
        if (target === undefined) return;
        if (!target.inScope) {
          // References into obj/-generated or NuGet-cache sources stay
          // visible as unresolved external dependencies instead of being
          // dropped silently.
          const key = `${element.source_file}\u0000${line}`;
          if (!externalPairs.has(key)) externalPairs.set(key, { from: element.source_file, specifier: target.label, line });
          return;
        }
        if (target.file === element.source_file) return;
        const key = `${element.source_file}\u0000${target.file}`;
        let lines = pairs.get(key);
        if (lines === undefined) { lines = new Map(); pairs.set(key, lines); }
        if (!lines.has(line)) lines.set(line, target.label);
      },
    });
    if ((contract.schemaVersion ?? null) !== EXPORT_SCHEMA) {
      fail('extract/csharp-exports-invalid', 'The graphify-csharp export uses a schema this adapter does not read.', {
        subject: { option: 'config.csharp.exports', file: relative },
        evidence: { schemaVersion: contract.schemaVersion ?? null, expected: EXPORT_SCHEMA },
        supportedFixes: ['regenerate the export with a compatible graphify-csharp tool version'],
      });
    }
  }

  const imports = [];
  for (const [key, lines] of pairs) {
    const [from, to] = key.split('\u0000');
    for (const line of [...lines.keys()].sort((a, b) => a - b).slice(0, EVIDENCE_LINES)) {
      imports.push({ from, to, specifier: lines.get(line), kind: 'static', line, resolved: true });
    }
  }
  for (const reference of externalPairs.values()) {
    imports.push({ from: reference.from, specifier: reference.specifier, kind: 'static', line: reference.line, resolved: false });
    unresolved.external += 1;
  }
  imports.sort((a, b) => compare(a.from, b.from) || a.line - b.line || compare(a.specifier, b.specifier));
  symbols.sort((a, b) => compare(a.file, b.file) || a.line - b.line || compare(a.name, b.name));

  onCapture?.({ coverage: 'source-only', model: CALL_MODEL, options: { exports: [...scope.exports], schema: EXPORT_SCHEMA }, reads: [] });
  const facts = {
    schema_version: 1, callModel: CALL_MODEL,
    repository: { ...describeRepository(root), language: id, adapter: `graphify-csharp@${EXPORT_SCHEMA}`, adapterRevision: REVISION },
    files, packageMarkers, imports, symbols, calls: [], unresolved,
  };
  // The pipeline injects this digest after extract() returns; computing it
  // here the same way lets the self-check below validate the final document.
  facts.repository.snapshotId = factsSnapshotId(facts);
  // The facts are a projection of an external compiler export rather than a
  // direct parse, so the adapter checks its own output before the pipeline's
  // generic gate reports it as an unknown extractor failure.
  const errors = schemaErrors('raw-facts', facts);
  if (errors.length) fail('extract/csharp-schema-invalid', 'The C# adapter produced facts that violate raw-facts.schema.json.', {
    subject: { adapter: id }, evidence: { errors: errors.slice(0, 20) }, supportedFixes: ['report this analyzer failure with the evidence'],
  });
  return facts;
}

// graphify-csharp exports are JSON.stringify(graph, null, 2) documents: array
// elements sit at exactly 4-space indentation, so element boundaries never
// collide with deeper lines. The contract object at the end self-describes
// the export. The scan is synchronous and chunked because adapters return
// facts directly, and a whole-document JSON.parse of a multi-hundred-
// megabyte export would needlessly hold a full parse tree in memory.
function readExport(root, relative, { onNode, onEdge }) {
  const file = path.resolve(root, relative);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    fail('extract/csharp-exports-missing', 'C# analysis reads a graphify-csharp export that is missing or unreadable.', {
      subject: { option: 'config.csharp.exports', file: relative }, evidence: { path: file },
      supportedFixes: [`regenerate the export with the pinned graphify-csharp dotnet tool as documented in ${EXPORT_DOC}`, 'fix the csharp.exports path'],
    });
  }
  let section = null, buffer = null, contractBuffer = null, contract = null;
  const counts = { nodes: 0, edges: 0 };
  const visit = element => {
    if (section === 'nodes') { onNode(element); counts.nodes += 1; } else { onEdge(element); counts.edges += 1; }
  };
  const onLine = line => {
    if (contractBuffer !== null) {
      contractBuffer.push(line);
      if (line === '  }') { contract = JSON.parse(contractBuffer.join('\n')); contractBuffer = null; }
      return;
    }
    // The buffer holds the contract object alone; the property key line it
    // follows is not part of the value being parsed.
    if (line === '  "graphify_csharp": {') { contractBuffer = ['{']; return; }
    const opening = /^  "(nodes|edges)": \[$/.exec(line);
    if (opening) { section = opening[1]; buffer = null; return; }
    if (section && /^ {2}\]/.test(line)) { section = null; buffer = null; return; }
    if (!section) return;
    if (buffer === null) { if (line === '    {') buffer = [line]; return; }
    buffer.push(line);
    if (line === '    }' || line === '    },') {
      visit(JSON.parse(buffer.join('\n').replace(/,\s*$/, '')));
      buffer = null;
    }
  };
  const decoder = new TextDecoder();
  const descriptor = fs.openSync(file, 'r');
  try {
    const chunk = Buffer.alloc(CHUNK);
    let carry = '';
    for (;;) {
      const read = fs.readSync(descriptor, chunk, 0, CHUNK, null);
      if (read === 0) break;
      // Streaming decode keeps a multi-byte character split across chunk
      // boundaries from corrupting the line it belongs to.
      const text = carry + decoder.decode(chunk.subarray(0, read), { stream: true });
      let start = 0;
      for (;;) {
        const end = text.indexOf('\n', start);
        if (end === -1) break;
        onLine(text.slice(start, end));
        start = end + 1;
      }
      carry = text.slice(start);
    }
    carry += decoder.decode();
    if (carry) onLine(carry);
  } catch (error) {
    if (error && error.diagnostics) throw error;
    fail('extract/csharp-exports-invalid', 'The graphify-csharp export could not be read as the documented JSON shape.', {
      subject: { option: 'config.csharp.exports', file: relative }, evidence: { reason: error.message },
      supportedFixes: [`regenerate the export as JSON.stringify(graph, null, 2) from the graphify-csharp tool, documented in ${EXPORT_DOC}`],
    });
  } finally {
    fs.closeSync(descriptor);
  }
  if (contract === null || !counts.nodes) {
    fail('extract/csharp-exports-invalid', 'The export is not the documented two-space graphify-csharp JSON shape, or it records no symbols.', {
      subject: { option: 'config.csharp.exports', file: relative }, evidence: { nodes: counts.nodes, edges: counts.edges },
      supportedFixes: [`regenerate the export as JSON.stringify(graph, null, 2) from the graphify-csharp tool, documented in ${EXPORT_DOC}`],
    });
  }
  const diagnostics = Array.isArray(contract.diagnostics) ? contract.diagnostics : [];
  if (diagnostics.length) {
    fail('extract/csharp-exports-invalid', 'The graphify-csharp export recorded extraction diagnostics; regenerate it from a clean build.', {
      subject: { option: 'config.csharp.exports', file: relative }, evidence: { diagnostics: diagnostics.slice(0, 5) },
      supportedFixes: ['resolve the reported extraction diagnostics and regenerate the export'],
    });
  }
  return { schemaVersion: contract.schema_version ?? null, counts };
}
