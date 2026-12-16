# C# source analysis

C# support reads a compiler-resolved symbol graph instead of parsing source.
Select it through the normal CLI:

```sh
node archify/bin/archify.mjs code-analysis check /path/to/repo --language csharp --config csharp-analysis.json --out out/csharp --json
```

The config lists the export files, repository-relative:

```json
{
  "include": ["src/**/*.cs"],
  "exclude": ["**/obj/**", "**/bin/**"],
  "csharp": { "exports": ["exports/product.json", "exports/tests.json"] }
}
```

## Prerequisites

[graphify-csharp](https://github.com/zachsaw/graphify-csharp) is a Roslyn-based
static graph exporter run separately from this analysis. Each export is a
`JSON.stringify(graph, null, 2)` document carrying a `csharp/v1` contract
object; generate one per project (or project group) and list them all in
`csharp.exports`. Exports and working tree should be regenerated together:
file contents are captured from the tree, dependencies from the exports, and
a stale export silently misses newer references.

A missing or unreadable export fails with `extract/csharp-exports-missing`;
an export with a different contract object, recorded extraction diagnostics,
or a shape other than the documented pretty-printed JSON fails with
`extract/csharp-exports-invalid`. Run from a clean build so the export records
no diagnostics.

## What is extracted

- Files: every `.cs` file in the configured include scope, captured from the
  working tree. Files under a `<Project>.Tests` directory (the
  xUnit/NUnit/MSTest convention) carry the `test` role; `obj/` and `bin/`
  output is excluded through the config like any other generated tree.
- Package markers: `.csproj` files inside the analyzed scope.
- Imports: compiler-resolved reference edges folded to file pairs. Each pair
  keeps up to five reference lines as evidence, and the referenced symbol's
  label is the specifier. References from analyzed files into `obj/`-generated
  or NuGet-cache sources are recorded as unresolved external dependencies
  instead of being dropped, so the `unresolved.external` counter stays honest.
- Symbols: type declarations, the namespace-level bindings of each file,
  labelled `class` for every type kind; members, parameters and locals are
  represented through reference edges only.
- Module grouping is the language-agnostic directory-depth policy; the
  `.csproj` markers are recorded as data and do not override it.

## Limits

- No call entries: the export records reference start positions without
  end-exclusive spans, so `calls` is empty and the call model establishes no
  call coverage. Call-dependent tooling reports nothing rather than guessing.
- No function measurements: the export has no cyclomatic-complexity or
  nesting data, so `functions` is absent and the complexity rule reports
  "not checked" rather than clean.
- DI, reflection and source-generator dispatch are static-only: the graph is
  compiler-resolved, which is what reference analysis needs, but it is not a
  runtime dispatch model.
- `obj/`-generated symbols (roughly 40% of export nodes in a
  source-generator-heavy tree) are outside the analyzed file set; edges into
  them count as external.
