# Local development learnings

## Change policy

- **Data: Compatible.** Existing records must survive and remain usable.
- **Contracts: Breakable.** No compatibility layer is required. A change to the contract with pi.server must be released and upgraded together with the corresponding pi.server change. Do not ship either side alone.
- **Behaviour: Breakable.** Previous outcomes and side effects need not be preserved.

These policies do not authorize deployment, migrations or changes to live data.

## TypeScript conventions

Use enums instead of unions of string literals. Reference enum members at call sites and in comparisons so usages stay linked to their definition.

## Keep test runs bounded

- On this workstation, an unrestricted Pilot runtime test run coincided with a system freeze that required a hard reboot. Start with the smallest relevant tests and run one suite at a time, including across subagents.
- Before running a broad suite, inspect its runner and explicitly cap concurrency. For Node use `node --import jiti/register --test --test-concurrency=1 <files>`. For Rust use `cargo test --jobs 1 ... -- --test-threads=1` (the two flags cap build and test concurrency separately).
- Do not run the full Pilot runtime or mounted integration suite through the harness by default. Report the focused checks and ask before doing heavier verification; do not launch broad suites in parallel.
