#!/bin/sh
# Standalone macOS & Linux installer for @extport/cli (https://extport.dev)
# Usage:
#   curl -fsSL https://extport.dev/install.sh | sh
#   curl -fsSL https://extport.dev/install.sh | sh -s -- port safari <url>
#   curl -fsSL https://extport.dev/install.sh | sh -s -- port firefox <url>

set -eu

# Keep Node 24 LTS for now: official Node 25+/26 Linux binaries dynamically link
# against libatomic.so.1, which is absent by default in minimal Debian/Ubuntu images.
NODE_VERSION="v24.22.3"
NODE_SHA256_DARWIN_ARM64="1d64136c8a43d648d1b3bad10797a4c995b1ca032d2bde8799de43b37f058fe5"
NODE_SHA256_DARWIN_X64="4daeec962855c1a6e66cda398a25037319dc1bbd4a0939188b3547afbbfb6490"
NODE_SHA256_LINUX_ARM64="261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8"
NODE_SHA256_LINUX_X64="061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2"

EXTPORT_HOME="${EXTPORT_HOME:-$HOME/.extport}"
EXTPORT_VERSION="${EXTPORT_VERSION:-latest}"
EXTPORT_NODE_DIST_BASE="${EXTPORT_NODE_DIST_BASE:-https://nodejs.org/dist}"
EXTPORT_NPM_REGISTRY="${EXTPORT_NPM_REGISTRY:-${NPM_CONFIG_REGISTRY:-https://registry.npmjs.org}}"
EXTPORT_TARBALL_URL="${EXTPORT_TARBALL_URL:-}"
EXTPORT_TARBALL_INTEGRITY="${EXTPORT_TARBALL_INTEGRITY:-}"
EXTPORT_NO_MODIFY_PATH="${EXTPORT_NO_MODIFY_PATH:-0}"
EXTPORT_LINK_DIR_SET=0
if [ "${EXTPORT_LINK_DIR+x}" = "x" ]; then
  EXTPORT_LINK_DIR_SET=1
fi
EXTPORT_LINK_DIR="${EXTPORT_LINK_DIR:-}"
EXTPORT_UPGRADE="${EXTPORT_UPGRADE:-0}"

say() {
  printf '%s\n' "$*"
}

fail() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

sh_single_quote() {
  printf '%s' "$1" | sed "s/'/'\\\\''/g"
}

print_curl_error() {
  exit_code="$1"
  url="$2"

  case "$exit_code" in
    6) error_desc="DNS resolution failed - could not resolve hostname" ;;
    7) error_desc="Connection refused - the server may be down or unreachable" ;;
    28) error_desc="Connection timed out" ;;
    35) error_desc="SSL/TLS connection error" ;;
    60) error_desc="SSL certificate verification failed" ;;
    *) error_desc="Network error" ;;
  esac

  {
    printf '\nerror: %s (curl exit code %s)\n' "$error_desc" "$exit_code"
    if [ -n "$url" ]; then
      printf '  Failed URL: %s\n' "$url"
      printf '  To debug, run: curl -v "%s"\n' "$url"
    fi
  } >&2
  exit 1
}

curl_download() {
  url="$1"
  dest="$2"

  set +e
  curl -fsSL --retry 3 --connect-timeout 15 "$url" -o "$dest"
  exit_code=$?
  set -e

  if [ "$exit_code" -ne 0 ]; then
    print_curl_error "$exit_code" "$url"
  fi
}

check_requirements() {
  missing=""
  for cmd in "$@"; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      if [ -n "$missing" ]; then
        missing="$missing, $cmd"
      else
        missing="$cmd"
      fi
    fi
  done

  if [ -n "$missing" ]; then
    fail "Missing required command(s): $missing. Please install them and retry."
  fi
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 -r "$1" | awk '{print $1}'
  else
    fail "No SHA-256 tool found (expected sha256sum, shasum, or openssl)."
  fi
}

detect_linux_libc() {
  # Prefer positive glibc detection first to avoid false musl positives
  # on glibc systems that also have musl-tools installed (e.g. Ubuntu/WSL).
  if command -v getconf >/dev/null 2>&1; then
    if getconf GNU_LIBC_VERSION >/dev/null 2>&1; then
      printf 'gnu'
      return
    fi
  fi

  if command -v ldd >/dev/null 2>&1; then
    ldd_out="$(ldd --version 2>&1 || true)"
    if printf '%s\n' "$ldd_out" | grep -qi musl; then
      printf 'musl'
      return
    fi
    if printf '%s\n' "$ldd_out" | grep -qiE 'gnu libc|glibc'; then
      printf 'gnu'
      return
    fi
  fi

  for loader in /lib/ld-musl-*.so*; do
    if [ -e "$loader" ]; then
      printf 'musl'
      return
    fi
  done

  printf 'gnu'
}

check_linux_compatibility() {
  if [ -f /etc/alpine-release ]; then
    say "extport's standalone Linux installer requires glibc (Alpine / musl is not supported by official Node.js binaries)."
    say "Install Node.js 20.12+ via your package manager (e.g. 'apk add nodejs npm') and run:"
    say "  npx @extport/cli"
    exit 1
  fi

  if [ "$(detect_linux_libc)" = "musl" ]; then
    say "extport's standalone Linux installer requires glibc (musl libc is not supported by official Node.js binaries)."
    say "Install Node.js 20.12+ via your package manager and run:"
    say "  npx @extport/cli"
    exit 1
  fi

  if [ -e /etc/NIXOS ]; then
    say "extport's standalone Linux installer uses standard dynamically linked Node.js binaries, which do not run directly on NixOS."
    say "Run it with Node.js 20.12+ from Nix instead (e.g. 'nix-shell -p nodejs'):"
    say "  npx @extport/cli"
    exit 1
  fi
}

OS="$(uname -s)"
ARCH="$(uname -m)"

case "$OS" in
  Darwin)
    NODE_OS="darwin"
    NODE_EXT="tar.xz"
    if [ "$ARCH" = "x86_64" ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = "1" ]; then
      ARCH="arm64"
    fi
    case "$ARCH" in
      arm64)
        NODE_ARCH="arm64"
        NODE_SHA256="$NODE_SHA256_DARWIN_ARM64"
        ;;
      x86_64)
        NODE_ARCH="x64"
        NODE_SHA256="$NODE_SHA256_DARWIN_X64"
        ;;
      *)
        fail "Unsupported macOS architecture: $ARCH"
        ;;
    esac
    check_requirements curl tar
    ;;
  Linux)
    check_linux_compatibility
    NODE_OS="linux"
    NODE_EXT="tar.gz"
    case "$ARCH" in
      aarch64|arm64)
        NODE_ARCH="arm64"
        NODE_SHA256="$NODE_SHA256_LINUX_ARM64"
        ;;
      x86_64|amd64)
        NODE_ARCH="x64"
        NODE_SHA256="$NODE_SHA256_LINUX_X64"
        ;;
      *)
        fail "Unsupported Linux architecture: $ARCH"
        ;;
    esac
    check_requirements curl tar gzip
    ;;
  *)
    say "extport's standalone installer currently supports macOS and Linux (x64 / arm64)."
    say "On other platforms, run it with Node.js (v20.12+):"
    say "  npx @extport/cli"
    exit 1
    ;;
esac

mkdir -p "$EXTPORT_HOME"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/extport-install.XXXXXX")"
STAGE_NODE=""
STAGE_APP=""
OLD_NODE=""
OLD_APP=""

cleanup() {
  rm -rf "$TMP_DIR"
  if [ -n "$STAGE_NODE" ]; then rm -rf "$STAGE_NODE"; fi
  if [ -n "$STAGE_APP" ]; then rm -rf "$STAGE_APP"; fi
  if [ -n "$OLD_NODE" ]; then rm -rf "$OLD_NODE"; fi
  if [ -n "$OLD_APP" ]; then rm -rf "$OLD_APP"; fi
}
trap cleanup EXIT INT TERM

NODE_DIR="$EXTPORT_HOME/node"
APP_DIR="$EXTPORT_HOME/app"
BIN_DIR="$EXTPORT_HOME/bin"
NODE_BIN="$NODE_DIR/bin/node"

# 1. Install or reuse bundled private Node.js runtime
CURRENT_NODE_VERSION=""
if [ -x "$NODE_BIN" ]; then
  CURRENT_NODE_VERSION="$("$NODE_BIN" -v 2>/dev/null || true)"
fi

if [ "$CURRENT_NODE_VERSION" = "$NODE_VERSION" ]; then
  say "Using bundled Node.js $NODE_VERSION"
else
  NODE_ARCHIVE="node-${NODE_VERSION}-${NODE_OS}-${NODE_ARCH}.${NODE_EXT}"
  NODE_URL="${EXTPORT_NODE_DIST_BASE%/}/${NODE_VERSION}/${NODE_ARCHIVE}"
  say "Downloading bundled Node.js ${NODE_VERSION} (${NODE_OS}-${NODE_ARCH})..."
  curl_download "$NODE_URL" "$TMP_DIR/$NODE_ARCHIVE"

  ACTUAL_SHA256="$(sha256_file "$TMP_DIR/$NODE_ARCHIVE")"
  if [ "$ACTUAL_SHA256" != "$NODE_SHA256" ]; then
    fail "SHA-256 mismatch for $NODE_ARCHIVE (expected $NODE_SHA256, got $ACTUAL_SHA256)"
  fi

  STAGE_NODE="$EXTPORT_HOME/.node-stage.$$"
  mkdir -p "$STAGE_NODE"
  case "$NODE_EXT" in
    tar.xz) tar -xJf "$TMP_DIR/$NODE_ARCHIVE" --strip-components=1 -C "$STAGE_NODE" ;;
    tar.gz) tar -xzf "$TMP_DIR/$NODE_ARCHIVE" --strip-components=1 -C "$STAGE_NODE" ;;
    *) fail "Unsupported archive format: $NODE_EXT" ;;
  esac

  if [ ! -x "$STAGE_NODE/bin/node" ]; then
    fail "Extracted Node.js archive is missing bin/node"
  fi
  if ! "$STAGE_NODE/bin/node" -v >/dev/null 2>&1; then
    "$STAGE_NODE/bin/node" -v >/dev/null || true
    if [ "$NODE_OS" = "linux" ]; then
      fail "Bundled Node.js ${NODE_VERSION} could not run on this Linux system (official Node.js binaries require glibc 2.28+). Install Node.js 20.12+ via your package manager and run: npx @extport/cli"
    else
      fail "Bundled Node.js ${NODE_VERSION} failed to execute."
    fi
  fi

  if [ -e "$NODE_DIR" ]; then
    OLD_NODE="$EXTPORT_HOME/.node-old.$$"
    mv "$NODE_DIR" "$OLD_NODE"
  fi
  mv "$STAGE_NODE" "$NODE_DIR"
  STAGE_NODE=""
  if [ -n "$OLD_NODE" ]; then
    rm -rf "$OLD_NODE"
    OLD_NODE=""
  fi
fi

# Read previous CLI version (if upgrading)
PREV_VERSION=""
if [ -f "$APP_DIR/package.json" ]; then
  PREV_VERSION="$(EXTPORT_PKG_PATH="$APP_DIR/package.json" "$NODE_BIN" -e '
    const fs = require("node:fs");
    try {
      const pkg = JSON.parse(fs.readFileSync(process.env.EXTPORT_PKG_PATH, "utf8"));
      if (typeof pkg.version === "string") process.stdout.write(pkg.version);
    } catch {}
  ' 2>/dev/null || true)"
fi

# 2. Fetch and verify @extport/cli tarball using the bundled Node.js runtime
say "Downloading @extport/cli..."
EXTPORT_TMP_DIR="$TMP_DIR" \
EXTPORT_VERSION="$EXTPORT_VERSION" \
EXTPORT_NPM_REGISTRY="$EXTPORT_NPM_REGISTRY" \
EXTPORT_TARBALL_URL="$EXTPORT_TARBALL_URL" \
EXTPORT_TARBALL_INTEGRITY="$EXTPORT_TARBALL_INTEGRITY" \
"$NODE_BIN" -e '
  const crypto = require("node:crypto");
  const fs = require("node:fs");
  const path = require("node:path");

  function verifyIntegrity(buf, integrity, shasum) {
    if (integrity) {
      const idx = integrity.indexOf("-");
      if (idx <= 0) throw new Error(`Unsupported integrity format: ${integrity}`);
      const algo = integrity.slice(0, idx);
      const expected = integrity.slice(idx + 1);
      const actual = crypto.createHash(algo).update(buf).digest("base64");
      if (actual !== expected) {
        throw new Error(`Integrity mismatch for @extport/cli tarball (expected ${integrity}, got ${algo}-${actual})`);
      }
      return;
    }
    if (shasum) {
      const actual = crypto.createHash("sha1").update(buf).digest("hex");
      if (actual !== shasum) {
        throw new Error(`SHA-1 mismatch for @extport/cli tarball (expected ${shasum}, got ${actual})`);
      }
    }
  }

  (async () => {
    const tmpDir = process.env.EXTPORT_TMP_DIR;
    const registry = (process.env.EXTPORT_NPM_REGISTRY || "https://registry.npmjs.org").replace(/\/+$/, "");
    const requestedVersion = process.env.EXTPORT_VERSION || "latest";
    let tarballUrl = process.env.EXTPORT_TARBALL_URL || "";
    let integrity = process.env.EXTPORT_TARBALL_INTEGRITY || "";
    let shasum = "";
    let version = "";

    if (!tarballUrl) {
      const metaRes = await fetch(`${registry}/@extport/cli/${encodeURIComponent(requestedVersion)}`, {
        headers: { accept: "application/json" },
      });
      if (!metaRes.ok) {
        throw new Error(`Failed to fetch @extport/cli@${requestedVersion} metadata from npm (HTTP ${metaRes.status})`);
      }
      const meta = await metaRes.json();
      tarballUrl = meta?.dist?.tarball || "";
      integrity = meta?.dist?.integrity || "";
      shasum = meta?.dist?.shasum || "";
      version = meta?.version || "";
      if (!tarballUrl) {
        throw new Error("npm registry response did not include a tarball URL");
      }
    }

    const tarRes = await fetch(tarballUrl);
    if (!tarRes.ok) {
      throw new Error(`Failed to download @extport/cli tarball (HTTP ${tarRes.status})`);
    }
    const buf = Buffer.from(await tarRes.arrayBuffer());
    verifyIntegrity(buf, integrity, shasum);
    fs.writeFileSync(path.join(tmpDir, "cli.tgz"), buf);
    if (version) {
      fs.writeFileSync(path.join(tmpDir, "cli-version.txt"), version);
    }
  })().catch((err) => {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
'

STAGE_APP="$EXTPORT_HOME/.app-stage.$$"
mkdir -p "$STAGE_APP"
tar -xzf "$TMP_DIR/cli.tgz" --strip-components=1 -C "$STAGE_APP"

if [ ! -f "$STAGE_APP/dist/cli.mjs" ]; then
  fail "Downloaded @extport/cli archive is missing dist/cli.mjs"
fi

if [ -e "$APP_DIR" ]; then
  OLD_APP="$EXTPORT_HOME/.app-old.$$"
  mv "$APP_DIR" "$OLD_APP"
fi
mv "$STAGE_APP" "$APP_DIR"
STAGE_APP=""
if [ -n "$OLD_APP" ]; then
  rm -rf "$OLD_APP"
  OLD_APP=""
fi

NEW_VERSION="$(EXTPORT_PKG_PATH="$APP_DIR/package.json" "$NODE_BIN" -e '
  const fs = require("node:fs");
  try {
    const pkg = JSON.parse(fs.readFileSync(process.env.EXTPORT_PKG_PATH, "utf8"));
    if (typeof pkg.version === "string") process.stdout.write(pkg.version);
  } catch {}
' 2>/dev/null || true)"

# 3. Write extport wrapper and shell env scripts
mkdir -p "$BIN_DIR"
ESCAPED_EXTPORT_HOME="$(sh_single_quote "$EXTPORT_HOME")"
WRAPPER_TMP="$TMP_DIR/extport"
cat > "$WRAPPER_TMP" <<EOF
#!/bin/sh
set -eu
if [ -z "\${EXTPORT_HOME:-}" ]; then
  EXTPORT_HOME='${ESCAPED_EXTPORT_HOME}'
fi
export EXTPORT_INSTALL_METHOD="installer"
export EXTPORT_HOME
exec "\$EXTPORT_HOME/node/bin/node" "\$EXTPORT_HOME/app/dist/cli.mjs" "\$@"
EOF
chmod 755 "$WRAPPER_TMP"
mv "$WRAPPER_TMP" "$BIN_DIR/extport"

ENV_FILE="$EXTPORT_HOME/env"
FISH_ENV_FILE="$EXTPORT_HOME/env.fish"
ENV_TMP="$TMP_DIR/env"
FISH_ENV_TMP="$TMP_DIR/env.fish"

if [ "$EXTPORT_HOME" = "$HOME/.extport" ]; then
  cat > "$ENV_TMP" <<'EOF'
#!/bin/sh
# extport shell setup
case ":${PATH:-}:" in
  *":$HOME/.extport/bin:"*) ;;
  *) export PATH="$HOME/.extport/bin:${PATH:-}" ;;
esac
EOF
  cat > "$FISH_ENV_TMP" <<'EOF'
# extport shell setup
fish_add_path "$HOME/.extport/bin"
EOF
else
  ESCAPED_BIN_DIR="$(sh_single_quote "$BIN_DIR")"
  cat > "$ENV_TMP" <<EOF
#!/bin/sh
# extport shell setup
_extport_bin='${ESCAPED_BIN_DIR}'
case ":\${PATH:-}:" in
  *":\${_extport_bin}:"*) ;;
  *) export PATH="\${_extport_bin}:\${PATH:-}" ;;
esac
unset _extport_bin
EOF
  cat > "$FISH_ENV_TMP" <<EOF
# extport shell setup
fish_add_path '${ESCAPED_BIN_DIR}'
EOF
fi
chmod 644 "$ENV_TMP" "$FISH_ENV_TMP"
mv "$ENV_TMP" "$ENV_FILE"
mv "$FISH_ENV_TMP" "$FISH_ENV_FILE"

# Verify the installed binary works
"$BIN_DIR/extport" --version >/dev/null

# Optional symlink into a standard PATH bin directory when writable without sudo
try_link_dir() {
  dir="$1"
  create_if_in_path="${2:-0}"

  if [ -z "$dir" ]; then
    return 1
  fi

  if [ ! -d "$dir" ]; then
    if [ "$create_if_in_path" = "1" ]; then
      case ":${PATH:-}:" in
        *":$dir:"*) mkdir -p "$dir" 2>/dev/null || return 1 ;;
        *) return 1 ;;
      esac
    else
      return 1
    fi
  fi

  if [ ! -w "$dir" ]; then
    return 1
  fi

  link_target="$dir/extport"
  if [ ! -e "$link_target" ] || [ -L "$link_target" ]; then
    ln -sf "$BIN_DIR/extport" "$link_target"
    LINKED_DIR="$dir"
    return 0
  fi

  return 1
}

LINKED_DIR=""
if [ "$EXTPORT_LINK_DIR_SET" = "1" ]; then
  try_link_dir "$EXTPORT_LINK_DIR" 0 || true
elif [ "$NODE_OS" = "linux" ]; then
  try_link_dir "$HOME/.local/bin" 1 || try_link_dir "/usr/local/bin" 0 || true
else
  try_link_dir "/usr/local/bin" 0 || true
fi

# 4. Configure shell PATH idempotently via env / env.fish
append_path_line() {
  rc_file="$1"
  line="$2"
  legacy_needle="$3"
  env_needle="$4"

  if [ -f "$rc_file" ]; then
    if grep -Fq "$BIN_DIR" "$rc_file" 2>/dev/null \
      || grep -Fq "$legacy_needle" "$rc_file" 2>/dev/null \
      || grep -Fq "$ENV_FILE" "$rc_file" 2>/dev/null \
      || grep -Fq "$FISH_ENV_FILE" "$rc_file" 2>/dev/null \
      || grep -Fq "$env_needle" "$rc_file" 2>/dev/null; then
      return 0
    fi
    if [ -s "$rc_file" ] && [ "$(tail -c 1 "$rc_file" | wc -l | tr -d '[:space:]')" = "0" ]; then
      printf '\n' >> "$rc_file"
    fi
  else
    mkdir -p "$(dirname "$rc_file")"
  fi

  printf '\n# extport\n%s\n' "$line" >> "$rc_file"
}

if [ "$EXTPORT_HOME" = "$HOME/.extport" ]; then
  POSIX_PATH_EXPR='$HOME/.extport/bin'
  POSIX_ENV_EXPR='$HOME/.extport/env'
  FISH_ENV_EXPR='$HOME/.extport/env.fish'
  POSIX_SOURCE_CMD='. "$HOME/.extport/env"'
  POSIX_RC_LINE='[ -f "$HOME/.extport/env" ] && . "$HOME/.extport/env"'
  FISH_SOURCE_CMD='source "$HOME/.extport/env.fish"'
  FISH_RC_LINE='test -f "$HOME/.extport/env.fish"; and source "$HOME/.extport/env.fish"'
else
  ESCAPED_ENV_FILE="$(sh_single_quote "$ENV_FILE")"
  ESCAPED_FISH_ENV_FILE="$(sh_single_quote "$FISH_ENV_FILE")"
  POSIX_PATH_EXPR="$BIN_DIR"
  POSIX_ENV_EXPR="$ENV_FILE"
  FISH_ENV_EXPR="$FISH_ENV_FILE"
  POSIX_SOURCE_CMD=". '${ESCAPED_ENV_FILE}'"
  POSIX_RC_LINE="[ -f '${ESCAPED_ENV_FILE}' ] && . '${ESCAPED_ENV_FILE}'"
  FISH_SOURCE_CMD="source '${ESCAPED_FISH_ENV_FILE}'"
  FISH_RC_LINE="test -f '${ESCAPED_FISH_ENV_FILE}'; and source '${ESCAPED_FISH_ENV_FILE}'"
fi

if [ "$EXTPORT_NO_MODIFY_PATH" != "1" ]; then
  if [ "$NODE_OS" = "darwin" ]; then
    # Always configure ~/.zshrc on macOS (the default login shell)
    append_path_line "$HOME/.zshrc" "$POSIX_RC_LINE" "$POSIX_PATH_EXPR" "$POSIX_ENV_EXPR"

    USER_SHELL="$(basename "${SHELL:-/bin/zsh}")"
    if [ -f "$HOME/.bash_profile" ] || [ "$USER_SHELL" = "bash" ]; then
      append_path_line "$HOME/.bash_profile" "$POSIX_RC_LINE" "$POSIX_PATH_EXPR" "$POSIX_ENV_EXPR"
    fi
    if [ -f "$HOME/.config/fish/config.fish" ] || [ "$USER_SHELL" = "fish" ]; then
      append_path_line "$HOME/.config/fish/config.fish" "$FISH_RC_LINE" "$POSIX_PATH_EXPR" "$FISH_ENV_EXPR"
    fi
  else
    # Linux: interactive bash reads ~/.bashrc; login shells read ~/.profile or ~/.bash_profile
    USER_SHELL="$(basename "${SHELL:-/bin/bash}")"
    CONFIGURED_RC=0

    if [ -f "$HOME/.bashrc" ] || [ "$USER_SHELL" = "bash" ]; then
      append_path_line "$HOME/.bashrc" "$POSIX_RC_LINE" "$POSIX_PATH_EXPR" "$POSIX_ENV_EXPR"
      CONFIGURED_RC=1
    fi
    if [ -f "$HOME/.profile" ]; then
      append_path_line "$HOME/.profile" "$POSIX_RC_LINE" "$POSIX_PATH_EXPR" "$POSIX_ENV_EXPR"
      CONFIGURED_RC=1
    fi
    if [ -f "$HOME/.bash_profile" ]; then
      append_path_line "$HOME/.bash_profile" "$POSIX_RC_LINE" "$POSIX_PATH_EXPR" "$POSIX_ENV_EXPR"
      CONFIGURED_RC=1
    fi
    if [ -f "$HOME/.zshrc" ] || [ "$USER_SHELL" = "zsh" ]; then
      append_path_line "$HOME/.zshrc" "$POSIX_RC_LINE" "$POSIX_PATH_EXPR" "$POSIX_ENV_EXPR"
      CONFIGURED_RC=1
    fi
    if [ -f "$HOME/.config/fish/config.fish" ] || [ "$USER_SHELL" = "fish" ]; then
      append_path_line "$HOME/.config/fish/config.fish" "$FISH_RC_LINE" "$POSIX_PATH_EXPR" "$FISH_ENV_EXPR"
      CONFIGURED_RC=1
    fi
    if [ "$CONFIGURED_RC" = "0" ]; then
      append_path_line "$HOME/.profile" "$POSIX_RC_LINE" "$POSIX_PATH_EXPR" "$POSIX_ENV_EXPR"
    fi
  fi
fi

# 5. If extra args were passed (`curl ... | sh -s -- port firefox <url>`), run immediately
if [ "$#" -gt 0 ]; then
  cleanup
  trap - EXIT INT TERM
  # curl | sh leaves stdin on the script pipe; reconnect to /dev/tty for interactive prompts
  if [ ! -t 0 ] && [ -t 2 ] && [ -z "${CI+x}" ] && [ -r /dev/tty ]; then
    exec < /dev/tty
  fi
  exec "$BIN_DIR/extport" "$@"
fi

if [ -n "$PREV_VERSION" ] && [ -n "$NEW_VERSION" ] && [ "$PREV_VERSION" != "$NEW_VERSION" ]; then
  say "Upgraded extport v${PREV_VERSION} -> v${NEW_VERSION} (${BIN_DIR}/extport)"
elif [ -n "$PREV_VERSION" ] && [ "$PREV_VERSION" = "$NEW_VERSION" ]; then
  say "extport v${NEW_VERSION} is up to date (${BIN_DIR}/extport)"
else
  say "Installed extport v${NEW_VERSION:-latest} (${BIN_DIR}/extport)"
fi

if [ "$EXTPORT_UPGRADE" = "1" ]; then
  exit 0
fi

IN_PATH=0
case ":${PATH:-}:" in
  *":$BIN_DIR:"*) IN_PATH=1 ;;
esac
if [ -n "$LINKED_DIR" ]; then
  case ":${PATH:-}:" in
    *":$LINKED_DIR:"*) IN_PATH=1 ;;
  esac
fi

if [ "$IN_PATH" = "0" ]; then
  if [ "$NODE_OS" = "darwin" ]; then
    DEFAULT_SHELL="/bin/zsh"
  else
    DEFAULT_SHELL="/bin/bash"
  fi
  SHELL_NAME="$(basename "${SHELL:-$DEFAULT_SHELL}")"
  case "$SHELL_NAME" in
    fish) RELOAD_CMD="$FISH_SOURCE_CMD" ;;
    *) RELOAD_CMD="$POSIX_SOURCE_CMD" ;;
  esac
  say ""
  say "To start using extport in this terminal, run:"
  say "  $RELOAD_CMD"
fi

say ""
say "Get started:"
if [ "$NODE_OS" = "darwin" ]; then
  say "  extport port safari <chrome-web-store-url>"
else
  say "  extport port firefox <chrome-web-store-url>"
fi
