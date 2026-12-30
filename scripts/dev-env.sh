# Source this file: `source scripts/dev-env.sh`
# Uses the project-local Node 24 and pnpm under .tools/ (nothing global). Falls back to your own Node 24+.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
if [ -d "$ROOT/.tools/node/bin" ]; then
  export PATH="$ROOT/.tools/bin:$ROOT/.tools/node/bin:$PATH"
  export COREPACK_HOME="$ROOT/.tools/corepack"
fi
