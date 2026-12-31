# Working in this repository

Determinalism runs real coding-agent CLIs against a scripted model. Read
[docs/architecture.md](docs/architecture.md) before you change `src/`. It has the module map and the rules
between the modules.

## Commands

`just` lists all commands. The important ones:

| Command | Use |
| --- | --- |
| `just setup` | Install the dependencies and the Git hooks |
| `just check` | Everything that CI checks without an agent CLI. Run it before you finish |
| `just fmt` | Format the code and fix lint findings |
| `just test-offline` | Tests that need no agent CLI |
| `just test` | All tests. Needs `codex`, `claude` and `tmux` on `PATH` |
| `just test-pinned` | All tests with the agent versions that CI uses |
| `just test-package` | Install the packed package in an empty project and use it |
| `just site` | Show the website while you write |
| `just test-site` | Build the website and test it with a browser. Needs Docker |

Run one test file with `npm run build && node --test test/run.test.ts`. Tests import the built package from
`dist/`, so build after each change in `src/`.

`just` needs [just](https://just.systems), [prek](https://prek.j178.dev), and
[cog](https://docs.cocogitto.io). The npm scripts in `package.json` work without them.

## What to run for a change

| Change | Checks |
| --- | --- |
| `src/agents/`, `src/model.ts`, `src/wire.ts`, `src/process.ts`, `src/sandbox.ts` | `just check` and `just test` |
| Other files in `src/` | `just check` |
| `package.json`, `tsconfig*.json`, the first example in `README.md` | `just test-package` |
| `.github/`, `.config/` | `just lint` |
| Documentation | `just lint`, and `just links` if you changed links |
| `site/`, or a new page in `docs/` | `just lint` and `just test-site` |

## Code

- TypeScript with erasable syntax only, because Node.js runs the tests without a build step.
- Formatting and lint rules are in `biome.json`. Do not format by hand.
- A new runtime dependency needs a good reason. The terminal driver is optional for consumers.
- Public types must not need `@types/node`. `just test-package` checks this.
- Comments explain why, not what. Name the behavior of the CLI or the system that makes the code necessary.
- Error messages name the problem and, if possible, the solution. They are part of the product.

## Tests

- Every fix has a test that fails without it.
- Test through the public API. Add a mode to `test/support/scripted-agent.mjs` for failures that a real CLI
  does not produce on demand.
- A test must not skip itself when a CLI is missing. It must not contact a live model or read credentials.
- Agents start slowly on a busy machine. Do not depend on short delays.
- Delete the artifacts and the temporary directories that a test creates.

## Documentation

- Change the documentation in the same commit as the behavior. `docs/README.md` lists the pages.
- The website shows the pages of `docs/`. [site/README.md](site/README.md) explains how. Add a new page to the
  sidebar in `site/astro.config.ts`.
- Write short sentences in plain English. State limits openly, and claim only what a test or a run showed.
- Record a choice that is expensive to change in `docs/decisions/`.
- `docs/CHANGELOG.md` is generated. Do not edit it.

## Commits and pull requests

A pull request becomes one commit on `main`, so its title counts and the commits of its branch do not. By
default, the title and the description of the pull request become the commit message.

- Titles follow [Conventional Commits](https://www.conventionalcommits.org): `feat`, `fix`, `docs`, `test`,
  `refactor`, `build`, `ci`, `style`, `chore`. A `!` after the type marks a breaking change of the public API.
- Each `feat` and `fix` on `main` is one line in the changelog. Write the title for users of the package: what
  changes for them, in lower case, without a period. Put independent features in separate pull requests.
- The description explains why, when the title does not. Keep it short, and leave out test results and the
  history of the branch.
- If you write another message for the merge, check it first with
  `cog --config .config/cog.toml verify --file <file>`. CI checks only the title of the pull request.
- Commits, issues, and artifacts are public. They must not contain secrets, personal paths, or host names.
