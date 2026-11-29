#!/usr/bin/env bash
# RelayBridge installer for macOS and Linux — the install.ps1 equivalent.
#
#   curl -fsSL https://raw.githubusercontent.com/maximyz3d/relaybridge/main/install.sh | bash
#
# Installs (or updates) a Git checkout at ~/.relaybridge, installs the locked
# Node dependencies, starts the bridge on http://127.0.0.1:8787, links the
# `relaybridge` CLI into ~/.local/bin, and opens the dashboard. Re-running it
# updates the checkout and restarts the bridge; the token, data/ and config
# stay in place. Windows uses install.ps1 instead.
#
# Options (after `bash -s --` when piping):
#   --dir PATH          install location (default: $RELAYBRIDGE_HOME or ~/.relaybridge)
#   --branch NAME       branch to install (default: main)
#   --port N            dashboard port (default: 8787)
#   --register-mcp      also register the RelayBridge MCP server with Codex and Claude
#   --no-start          install only; do not start the bridge
#   --no-browser        do not open the dashboard
#   -h, --help          show this help
set -euo pipefail

REPO_URL="${RELAYBRIDGE_REPO_URL:-https://github.com/maximyz3d/relaybridge.git}"
INSTALL_DIR="${RELAYBRIDGE_HOME:-$HOME/.relaybridge}"
BRANCH="${RELAYBRIDGE_BRANCH:-main}"
PORT="${RELAYBRIDGE_PORT:-8787}"
REGISTER_MCP=0
START=1
OPEN_BROWSER=1

say()  { printf '\033[36m[RelayBridge]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[RelayBridge] %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[31m[RelayBridge] %s\033[0m\n' "$*" >&2; exit 1; }
usage() {
  cat <<'EOF'
RelayBridge installer for macOS and Linux.

  curl -fsSL https://raw.githubusercontent.com/maximyz3d/relaybridge/main/install.sh | bash
  curl -fsSL https://raw.githubusercontent.com/maximyz3d/relaybridge/main/install.sh | bash -s -- [options]

Options:
  --dir PATH          install location (default: $RELAYBRIDGE_HOME or ~/.relaybridge)
  --branch NAME       branch to install (default: main)
  --port N            dashboard port (default: 8787)
  --register-mcp      also register the RelayBridge MCP server with Codex and Claude
  --no-start          install only; do not start the bridge
  --no-browser        do not open the dashboard
  -h, --help          show this help
EOF
}

# Everything runs inside main(): bash parses the whole function before running
# it, so a child process reading stdin cannot swallow the rest of a piped
# `curl ... | bash` install.
main() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dir) [[ $# -ge 2 ]] || die '--dir requires a path'; INSTALL_DIR="$2"; shift 2 ;;
      --branch) [[ $# -ge 2 ]] || die '--branch requires a name'; BRANCH="$2"; shift 2 ;;
      --port) [[ $# -ge 2 ]] || die '--port requires a number'; PORT="$2"; shift 2 ;;
      --register-mcp) REGISTER_MCP=1; shift ;;
      --no-start) START=0; shift ;;
      --no-browser) OPEN_BROWSER=0; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "unknown option: $1 (see --help)" ;;
    esac
  done
  [[ "$PORT" =~ ^[0-9]+$ ]] && (( PORT >= 1 && PORT <= 65535 )) || die "invalid port: $PORT"

  # ---------------------------------------------------------------------------
  # Platform and prerequisites
  # ---------------------------------------------------------------------------
  os_name="$(uname -s)"
  case "$os_name" in
    Darwin) os_label=macOS ;;
    Linux) os_label=Linux ;;
    MINGW*|MSYS*|CYGWIN*) die 'On Windows, run install.ps1 in PowerShell instead (see README "One-Line Install").' ;;
    *) die "unsupported operating system: $os_name" ;;
  esac
  say "installing for $os_label ($(uname -m)) into $INSTALL_DIR"

  if [[ "$os_label" == Linux ]] && { [[ -n "${WSL_DISTRO_NAME:-}" ]] || grep -qi microsoft /proc/version 2>/dev/null; }; then
    case "$INSTALL_DIR" in
      /mnt|/mnt/*) die "on WSL, install under the Linux home directory, not $INSTALL_DIR" ;;
    esac
  fi

  install_hint_node() {
    if [[ "$os_label" == macOS ]]; then
      echo '  Install it with Homebrew:  brew install node'
      echo '  or download it from https://nodejs.org (LTS).'
    else
      echo '  Install Node 22 from your distribution or https://nodejs.org/en/download (LTS),'
      echo '  for Debian/Ubuntu/WSL you can also run setup-wsl.sh from this repository.'
    fi
  }

  command -v git >/dev/null 2>&1 || {
    if [[ "$os_label" == macOS ]]; then
      die 'git is required. Run: xcode-select --install   (then rerun this installer)'
    fi
    die 'git is required. Install it with your package manager (for example: sudo apt-get install -y git).'
  }
  command -v curl >/dev/null 2>&1 || die 'curl is required.'
  if ! command -v node >/dev/null 2>&1; then
    if [[ "$os_label" == macOS ]] && command -v brew >/dev/null 2>&1; then
      say 'Node.js not found — installing it with Homebrew'
      brew install node < /dev/null || { warn 'brew install node failed'; install_hint_node; exit 1; }
    else
      warn 'Node.js 20.3 or newer is required.'
      install_hint_node
      exit 1
    fi
  fi
  node -e '
    const [maj, min] = process.versions.node.split(".").map(Number);
    process.exit(maj > 20 || (maj === 20 && min >= 3) ? 0 : 1);
  ' || { warn "Node.js $(node -v) is too old; RelayBridge needs 20.3 or newer."; install_hint_node; exit 1; }
  command -v npm >/dev/null 2>&1 || die 'npm is required (it ships with Node.js).'
  say "node $(node -v), npm $(npm -v)"

  # node-pty has prebuilt binaries for macOS but compiles from source on Linux.
  # Without a compiler the bridge still runs, but terminals fall back to pipe mode
  # and interactive provider sign-in terminals cannot work.
  if [[ "$os_label" == Linux ]]; then
    missing_build=()
    for tool in make g++ python3; do command -v "$tool" >/dev/null 2>&1 || missing_build+=("$tool"); done
    if (( ${#missing_build[@]} )); then
      warn "missing build tools for interactive terminals: ${missing_build[*]}"
      warn '  Debian/Ubuntu: sudo apt-get install -y build-essential python3'
      warn '  Fedora:        sudo dnf install -y gcc-c++ make python3'
      warn '  Arch:          sudo pacman -S --needed base-devel python'
    fi
  fi

  # ---------------------------------------------------------------------------
  # Source checkout
  # ---------------------------------------------------------------------------
  if [[ -d "$INSTALL_DIR/.git" ]]; then
    say "updating the existing checkout ($BRANCH)"
    if [[ -n "$(git -C "$INSTALL_DIR" status --porcelain --untracked-files=no)" ]]; then
      die "$INSTALL_DIR has local changes to tracked files; commit or stash them, then rerun."
    fi
    git -C "$INSTALL_DIR" fetch --quiet origin "$BRANCH"
    git -C "$INSTALL_DIR" checkout --quiet "$BRANCH" 2>/dev/null \
      || git -C "$INSTALL_DIR" checkout --quiet -b "$BRANCH" "origin/$BRANCH"
    git -C "$INSTALL_DIR" merge --quiet --ff-only "origin/$BRANCH" \
      || die "could not fast-forward $INSTALL_DIR to origin/$BRANCH; resolve it by hand, then rerun."
  elif [[ -e "$INSTALL_DIR" ]] && [[ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null)" ]]; then
    die "$INSTALL_DIR exists and is not a RelayBridge Git checkout. Move it aside or pass --dir."
  else
    say "cloning $REPO_URL ($BRANCH)"
    mkdir -p "$(dirname "$INSTALL_DIR")"
    git clone --quiet --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
  fi
  cd "$INSTALL_DIR"
  say "source at $(git rev-parse --short HEAD) — version $(cat VERSION 2>/dev/null || echo unknown)"

  # ---------------------------------------------------------------------------
  # Dependencies
  # ---------------------------------------------------------------------------
  say 'installing locked dependencies (npm ci)'
  if ! npm ci --no-audit --no-fund < /dev/null; then
    warn 'npm ci failed; retrying without the optional terminal module (node-pty)'
    npm ci --no-audit --no-fund --omit=optional < /dev/null || die 'npm ci failed'
  fi
  if node -e "require('node-pty')" >/dev/null 2>&1; then
    # The darwin prebuild of node-pty's spawn-helper unpacks without its execute
    # bit; the server repairs it at startup too, but fix it here as well.
    node -e "
      const path = require('path');
      const r = require('./lib/platform').ensurePtySpawnHelperExecutable(path.dirname(require.resolve('node-pty/package.json')));
      for (const f of r.failed) console.error('cannot make executable: ' + f.file + ' (' + f.detail + ')');
    "
    say 'node-pty: ready — interactive terminals available'
  else
    warn 'node-pty is not available — terminals will run in pipe mode (no interactive sign-in).'
    [[ "$os_label" == Linux ]] && warn 'Install the build tools listed above, then run: npm rebuild node-pty'
  fi

  # ---------------------------------------------------------------------------
  # CLI on PATH
  # ---------------------------------------------------------------------------
  # A wrapper rather than a symlink: bin/relaybridge.js is not tracked as
  # executable, and changing its mode here would dirty the checkout (and the
  # build identity, which includes Git file modes).
  bin_dir="$HOME/.local/bin"
  mkdir -p "$bin_dir"
  printf '#!/bin/sh\nexec node "%s/bin/relaybridge.js" "$@"\n' "$INSTALL_DIR" > "$bin_dir/relaybridge"
  chmod 755 "$bin_dir/relaybridge"
  case ":$PATH:" in
    *":$bin_dir:"*) say "CLI installed: $bin_dir/relaybridge" ;;
    *)
      say "CLI installed at $bin_dir/relaybridge"
      shell_rc="$HOME/.profile"
      case "${SHELL:-}" in */zsh) shell_rc="$HOME/.zshrc" ;; */bash) shell_rc="$HOME/.bashrc" ;; esac
      if ! grep -qs '\.local/bin' "$shell_rc"; then
        printf '\n# Added by the RelayBridge installer\nexport PATH="$HOME/.local/bin:$PATH"\n' >> "$shell_rc"
        say "added ~/.local/bin to PATH in $shell_rc (open a new terminal to use \`relaybridge\`)"
      fi
      ;;
  esac

  # ---------------------------------------------------------------------------
  # Start, register, open
  # ---------------------------------------------------------------------------
  url="http://127.0.0.1:$PORT"
  if [[ $START -eq 1 ]]; then
    say "starting the bridge on $url"
    PORT="$PORT" RELAYBRIDGE_PORT="$PORT" ./start.sh
    if [[ $REGISTER_MCP -eq 1 ]]; then
      say 'registering the RelayBridge MCP server with Codex and Claude'
      ./install-mcp.sh --bridge-url "$url" || warn 'MCP registration failed; rerun ./install-mcp.sh from the install directory'
    fi
    if [[ $OPEN_BROWSER -eq 1 ]]; then
      if [[ "$os_label" == macOS ]]; then
        open "$url" >/dev/null 2>&1 || true
      elif command -v xdg-open >/dev/null 2>&1 && [[ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]]; then
        xdg-open "$url" >/dev/null 2>&1 || true
      fi
    fi
  fi

  cat <<EOF

RelayBridge is installed in $INSTALL_DIR
  Dashboard:  $url
  Start:      $INSTALL_DIR/start.sh          (background; --fg for foreground)
  Stop:       $INSTALL_DIR/start.sh --stop
  Update:     rerun this installer
  CLI:        relaybridge status
  MCP:        $INSTALL_DIR/install-mcp.sh    (register with Codex and Claude)
EOF
}

main "$@"
