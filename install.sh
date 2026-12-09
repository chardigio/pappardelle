#!/bin/bash

# install.sh - Install Pappardelle workspace manager
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/chardigio/pappardelle/main/install.sh | bash
#
# Or from a local clone:
#   ./install.sh
#
# This script:
# 1. Checks prerequisites (the pinned Bun canary, which it downloads when no
#    Bun on the machine is that build, a C compiler, tmux, jq)
# 2. Clones chardigio/pappardelle to ~/.pappardelle/repo/, or, run from a
#    local clone, uses that clone
# 3. Typechecks and builds it. A local clone's build is copied to
#    ~/.pappardelle/local/, so later builds in the clone don't go live until
#    the next install
# 4. Links `pappardelle` and `idow` in ~/.local/bin/ to the installed build
# 5. Creates required directories (~/.worktrees/, ~/.pappardelle/), and moves
#    state an older build kept in files into the state database
# 6. Installs skill helper scripts to ~/.pappardelle/scripts/
# 7. Installs the Pappardelle plugin (skills and hooks) from the installed
#    build into Claude Code, Codex and agy (`pappardelle plugin install`), and adds
#    the MCP server to the agents that don't get it from the plugin
#    (`pappardelle mcp install`)

set -e

# Color codes
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
BOLD='\033[1m'
NC='\033[0m'

print_status() { echo -e "${GREEN}✓${NC} $1"; }
print_warning() { echo -e "${YELLOW}!${NC} $1"; }
print_error() { echo -e "${RED}✗${NC} $1"; }
print_info() { echo -e "${BLUE}→${NC} $1"; }

PAPPARDELLE_DIR="$HOME/.pappardelle"
REPO_DIR="$PAPPARDELLE_DIR/repo"
LOCAL_INSTALL_DIR="$PAPPARDELLE_DIR/local"
LOCAL_BIN="$HOME/.local/bin"
WORKTREES_DIR="$HOME/.worktrees"
REPO_URL="https://github.com/chardigio/pappardelle.git"
# The one Bun build that compiles Pappardelle: a canary, since no release can
# compile ahead of time yet, and the executable only runs what that exact
# build compiled. BUN_VERSION is its npm version, which is how it downloads;
# BUN_REVISION is the commit it reports. package.json's engines.bun and
# mise.toml name the same build; runtime-compat.test.ts checks they agree.
BUN_VERSION=1.4.5-canary.20261208.1
BUN_REVISION=2afc4958677ba25c014749ae4e06994062f2e11b
PRIVATE_BUN_DIR="$PAPPARDELLE_DIR/bun"
BUN_REGISTRY_URL="${PAPPARDELLE_BUN_REGISTRY_URL:-https://registry.npmjs.org}"
REPO_URL="${PAPPARDELLE_REPO_URL:-$REPO_URL}"

# Kept here rather than read from the registry, so a registry that serves
# another tarball under BUN_VERSION can't change what is installed.
bun_package_sha256() {
    case "$1" in
        bun-darwin-aarch64) echo c027a8dcd96712964b57b5643aa0069d7538ba07373a3e52e3fcda6b8b192b35 ;;
        bun-darwin-x64-baseline) echo ec9e124f4b712f5e5ebc5d78662086de37e9e4d54e15ff0df7e83e1e4d53064c ;;
        bun-linux-aarch64) echo a1223b2462427ef275f97a5c966fb9950f0d06efa8ab81c7b41eddda1a8913fc ;;
        bun-linux-x64-baseline) echo 08d05f5d9ae9f154cb2bdde694badeac91dcbd7c4d7d478ece28a2edd34e970b ;;
    esac
}

bun_is_pinned() {
    [[ "$("$1" --no-env-file --config=/dev/null -p 'Bun.revision' 2>/dev/null)" == "$BUN_REVISION" ]]
}

# Pin the updater's Bun first, then PATH, the standard user install, and our
# private runtime. This works from tmux's non-interactive environment too.
find_bun() {
    local candidate
    for candidate in "${PAPPARDELLE_BUN:-}" "$(command -v bun 2>/dev/null || true)" \
        "$HOME/.bun/bin/bun" "$PRIVATE_BUN_DIR/current/bun"; do
        [[ -x "$candidate" ]] || continue
        if bun_is_pinned "$candidate"; then
            # Without Bun's .env and bunfig.toml: the TUI runs this from a
            # workspace, whose bunfig.toml preload would print into the captured path.
            "$candidate" --no-env-file --config=/dev/null -p 'process.execPath'
            return 0
        fi
    done
    return 1
}

# Downloads BUN_VERSION from npm, where a canary keeps its version for good,
# and checks it against its pinned digest before changing the private runtime
# link. x64 baseline builds also run on machines without AVX2.
install_private_bun() {
    local os arch
    case "$(uname -s)" in
        Darwin) os=darwin ;;
        Linux) os=linux ;;
        *) print_error "No supported Bun build for $(uname -s)" >&2; return 1 ;;
    esac
    case "$(uname -m)" in
        arm64 | aarch64) arch=aarch64 ;;
        x86_64 | amd64) arch=x64-baseline ;;
        *) print_error "No supported Bun build for $(uname -m)" >&2; return 1 ;;
    esac
    local tmp expected actual package url destination
    package="bun-${os}-${arch}"
    expected="$(bun_package_sha256 "$package")"
    url="$BUN_REGISTRY_URL/@oven/$package/-/$package-$BUN_VERSION.tgz"
    tmp="$(mktemp -d)"
    print_info "Pappardelle builds with Bun canary $BUN_VERSION (commit ${BUN_REVISION:0:9}), which no Bun here is; downloading it for Pappardelle (your own Bun is not changed)" >&2
    if ! curl -fsSL "$url" -o "$tmp/bun.tgz"; then
        print_error "Could not download $url" >&2
        rm -rf "$tmp"; return 1
    fi
    if command -v shasum &>/dev/null; then
        actual="$(shasum -a 256 "$tmp/bun.tgz" | cut -d' ' -f1)"
    else
        actual="$(sha256sum "$tmp/bun.tgz" | cut -d' ' -f1)"
    fi
    if [[ "$actual" != "$expected" ]]; then
        print_error "Checksum mismatch for $url; not installing it" >&2
        rm -rf "$tmp"; return 1
    fi
    if ! tar -xzf "$tmp/bun.tgz" -C "$tmp" || ! bun_is_pinned "$tmp/package/bin/bun"; then
        print_error "Downloaded Bun could not run on this machine" >&2
        rm -rf "$tmp"; return 1
    fi
    mkdir -p "$PRIVATE_BUN_DIR"
    destination="$(mktemp -d "$PRIVATE_BUN_DIR/release.XXXXXX")"
    mv "$tmp/package/bin/bun" "$destination/bun"
    rm -rf "$tmp"
    ln -sfn "$destination" "$PRIVATE_BUN_DIR/current"
    # Each release is about 150 MB, and only the one `current` names is used.
    find "$PRIVATE_BUN_DIR" -mindepth 1 -maxdepth 1 -name 'release.*' ! -path "$destination" -exec rm -rf {} +
    printf '%s\n' "$PRIVATE_BUN_DIR/current/bun"
}

# The build type checks only the code it compiles, which leaves out code that
# nothing calls, so without the typecheck a type error there still builds.
build_checkout() {
    print_info "Installing dependencies, typechecking and building..."
    if ! (cd "$1" && bun install --frozen-lockfile --silent && bun run typecheck && bun run build); then
        print_error "bun install, typecheck or build failed; your current install is unchanged"
        return 1
    fi
}

# Moves $1 to $2, keeping what was at $2 as $2.previous for a rollback.
# Hooks run scripts from the install on every agent tool call, so nothing may
# go between the two moves.
swap_into_place() {
    local new="$1" dest="$2"
    rm -rf "$dest.previous"
    if [[ -e "$dest" ]]; then
        mv "$dest" "$dest.previous" && mv "$new" "$dest"
    else
        mv "$new" "$dest"
    fi
}

# Clones and builds into a staging folder next to $REPO_DIR, and moves it into
# place only after the build succeeds. The shim runs from $REPO_DIR/dist, so
# deleting $REPO_DIR first (as the installer used to) left no working
# Pappardelle when the clone or `bun install` failed. The replaced install is
# kept at $REPO_DIR.previous as a rollback.
install_repo_atomically() {
    local stage
    mkdir -p "$PAPPARDELLE_DIR"
    stage="$(mktemp -d "$PAPPARDELLE_DIR/repo.staging.XXXXXX")"

    print_info "Cloning pappardelle..."
    if ! git clone --quiet "$REPO_URL" "$stage/repo"; then
        print_error "Failed to clone $REPO_URL; your current install is unchanged"
        rm -rf "$stage"; return 1
    fi

    if ! build_checkout "$stage/repo"; then
        rm -rf "$stage"; return 1
    fi

    if ! swap_into_place "$stage/repo" "$REPO_DIR"; then
        print_error "Could not move the new build into $REPO_DIR"
        rm -rf "$stage"; return 1
    fi
    rm -rf "$stage"
    print_status "Built successfully and installed to $REPO_DIR"
}

# Prints the pappardelle clone that holds the install script at $1. Under
# `curl | bash` there is no script file, and dirname "" is ".", which used to
# make any pappardelle checkout in the current directory (such as the repo a
# TUI's `U` update runs from) count as the install and get rebuilt in place.
local_clone_dir() {
    local script="$1" dir
    [[ -n "$script" && -f "$script" ]] || return 1
    dir="$(cd "$(dirname "$script")" && pwd)" || return 1
    grep -q '"name".*"pappardelle"' "$dir/package.json" 2>/dev/null || return 1
    printf '%s\n' "$dir"
}

# Copies the build of the local clone at $REPO_DIR to $LOCAL_INSTALL_DIR,
# which the shim, idow and the agents' plugin then run from. The native
# binary embeds Bun and the dependencies, so node_modules stays behind.
install_local_snapshot() {
    local stage sha
    mkdir -p "$PAPPARDELLE_DIR"
    stage="$(mktemp -d "$PAPPARDELLE_DIR/local.staging.XXXXXX")"
    mkdir "$stage/local"
    if ! (cd "$REPO_DIR" && cp -R dist scripts plugins .claude-plugin package.json "$stage/local/"); then
        print_error "Could not copy the build from $REPO_DIR; your current install is unchanged"
        rm -rf "$stage"; return 1
    fi
    find "$stage/local" -name __pycache__ -type d -prune -exec rm -rf {} +
    if sha="$(git -C "$REPO_DIR" log -1 --format=%h -- .)" && [[ -n "$sha" ]]; then
        if [[ -n "$(git -C "$REPO_DIR" status --porcelain -- .)" ]]; then
            sha="$sha-dirty"
        fi
        printf '%s\n' "$sha" > "$stage/local/commit-sha"
    fi
    if ! swap_into_place "$stage/local" "$LOCAL_INSTALL_DIR"; then
        print_error "Could not move the new build into $LOCAL_INSTALL_DIR"
        rm -rf "$stage"; return 1
    fi
    rm -rf "$stage"
    print_status "Installed $REPO_DIR${sha:+ ($sha)} to $LOCAL_INSTALL_DIR"
}

# Builds the local clone at $REPO_DIR and sets INSTALL_DIR to what the rest of
# the installer links: the snapshot, or the release clone itself, which runs in
# place so its tag keeps driving the version and the update check.
install_local_clone() {
    print_status "Running from local clone: $REPO_DIR"
    if ! build_checkout "$REPO_DIR"; then
        print_info "Try manually: cd $REPO_DIR && bun install --frozen-lockfile && bun run typecheck && bun run build"
        return 1
    fi
    print_status "Built successfully"
    INSTALL_DIR="$REPO_DIR"
    if [[ ! "$REPO_DIR" -ef "$PAPPARDELLE_DIR/repo" ]]; then
        install_local_snapshot || return 1
        INSTALL_DIR="$LOCAL_INSTALL_DIR"
    fi
}

# Copies each skill's scripts/ to $PAPPARDELLE_DIR/scripts/<skill>/, where the
# skills run them from, replacing what an earlier install left there. Scripts
# a skill stopped shipping, such as sous-chef's after it moved onto the
# pappardelle CLI, would otherwise stay behind and keep getting run.
install_skill_scripts() {
    local dest="$PAPPARDELLE_DIR/scripts" src skill script
    rm -rf "$dest"
    for src in "$INSTALL_DIR"/plugins/pappardelle/skills/*/scripts; do
        [[ -d "$src" ]] || continue
        skill="$(basename "$(dirname "$src")")"
        mkdir -p "$dest/$skill"
        for script in "$src"/*.sh; do
            [[ -f "$script" ]] || continue
            cp "$script" "$dest/$skill/"
            chmod +x "$dest/$skill/$(basename "$script")"
        done
        print_status "Installed $skill scripts to $dest/$skill/"
    done
}

# Writes the `pappardelle` shim, which runs $INSTALL_DIR's executable.
# Rendered from a template so install-shim.test.ts runs the shim this writes.
install_shim() {
    local template="$INSTALL_DIR/scripts/pappardelle-shim-template.sh" content
    if [[ ! -f "$template" ]]; then
        print_error "Shim template not found at $template"
        return 1
    fi
    content="$(<"$template")"
    mkdir -p "$LOCAL_BIN"
    # Split around the placeholder rather than substitute it: bash 5.2 turns an
    # unquoted & in the replacement into the match, and bash 3.2 (macOS's
    # /bin/bash) keeps quotes around the replacement literally.
    printf '%s%s%s\n' "${content%%__EXECUTABLE__*}" "$INSTALL_DIR/dist/pappardelle" "${content#*__EXECUTABLE__}" > "$LOCAL_BIN/pappardelle"
    chmod +x "$LOCAL_BIN/pappardelle"
}

# Tests source this file to call the functions above without running the
# installer.
if [[ "${PAPPARDELLE_INSTALL_SOURCE_ONLY:-}" == 1 ]]; then
    # shellcheck disable=SC2317 # exit is reached only when not sourced
    return 0 2>/dev/null || exit 0
fi

LOCAL_MODE=false
if LOCAL_CLONE="$(local_clone_dir "${BASH_SOURCE[0]:-}")"; then
    LOCAL_MODE=true
    REPO_DIR="$LOCAL_CLONE"
fi

echo ""
echo -e "${BOLD}Pappardelle Installer${NC}"
echo "====================="
echo ""
echo "Interactive workspace manager for Claude Code + git worktrees"
echo ""

# ============================================================================
# Prerequisite Checks
# ============================================================================

MISSING=()

# Use the same verified Bun for installation and building.
BUN_BIN=""
if BUN_BIN="$(find_bun)"; then
    print_status "Bun $("$BUN_BIN" --revision) at $BUN_BIN"
elif BUN_BIN="$(install_private_bun)"; then
    print_status "Bun installed for Pappardelle at $BUN_BIN"
else
    BUN_BIN=""
    print_error "Pappardelle builds with Bun canary $BUN_VERSION, and downloading it failed"
    MISSING+=("bun $BUN_VERSION")
fi
if [[ -n "$BUN_BIN" ]]; then
    PATH="$(dirname "$BUN_BIN"):$PATH"
    export PATH
fi

# The build compiles Pappardelle's pty library (source/pty-shim.c).
# macOS has a cc that only offers to install the Command Line Tools.
if cc --version &>/dev/null; then
    print_status "C compiler (cc) installed"
else
    print_error "cc not found (the build compiles a small C library)"
    print_info "Install build-essential (Debian, Ubuntu) or the Xcode Command Line Tools (xcode-select --install)"
    MISSING+=("cc")
fi

# Check tmux
if command -v tmux &>/dev/null; then
    TMUX_VERSION="$(tmux -V)"
    print_status "$TMUX_VERSION installed"
    if [[ $TMUX_VERSION =~ ([0-9]+)\.([0-9]+) ]] && \
       (( BASH_REMATCH[1] < 3 || (BASH_REMATCH[1] == 3 && BASH_REMATCH[2] <= 7) )); then
        print_info "Use a tmux build with the synchronized-output fix; stable 3.7c still flickers."
        print_info "Upgrade and restart instructions: https://github.com/chardigio/pappardelle#tmux-version"
    fi
else
    print_warning "tmux not found (needed for pappardelle TUI layout)"
    print_info "Install with: brew install tmux"
fi

# Check jq
if command -v jq &>/dev/null; then
    print_status "jq installed"
else
    print_warning "jq not found (needed for hooks)"
    print_info "Install with: brew install jq"
fi

# Check git
if command -v git &>/dev/null; then
    print_status "git installed"
else
    print_error "git not found"
    MISSING+=("git")
fi

# Check yq (YAML processor - required for reading .pappardelle.yml)
# 4.47 is the first yq that reads YAML merge keys the way the spec (and the
# TUI) does; see merge_config_layers in scripts/provider-helpers.sh.
YQ_MIN_MINOR=47
if command -v yq &>/dev/null; then
    yq_version=$(yq --version | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)
    yq_major=${yq_version%%.*}
    yq_minor=${yq_version#*.}
    yq_minor=${yq_minor%%.*}
    if [[ "$yq_major" -gt 4 || ( "$yq_major" -eq 4 && "$yq_minor" -ge "$YQ_MIN_MINOR" ) ]]; then
        print_status "yq installed ($yq_version)"
    else
        print_error "yq ${yq_version:-of unknown version} is too old (need 4.${YQ_MIN_MINOR} or newer)"
        print_info "Upgrade with: brew upgrade yq, or see https://github.com/mikefarah/yq#install"
        MISSING+=("yq")
    fi
else
    print_error "yq not found (required for reading .pappardelle.yml)"
    print_info "Install with: brew install yq"
    MISSING+=("yq")
fi

# Check claude (Claude Code CLI)
if command -v claude &>/dev/null; then
    print_status "Claude Code installed"
else
    print_warning "Claude Code not found (needed for AI-assisted workspaces)"
    print_info "Install with: curl -fsSL https://claude.ai/install.sh | bash"
fi

# Optional: check linctl
if command -v linctl &>/dev/null; then
    print_status "linctl installed (Linear integration)"
else
    print_info "linctl not found (optional, for Linear integration)"
    print_info "Install with: brew tap raegislabs/linctl && brew install linctl"
fi

# Optional: check bd
if command -v bd &>/dev/null; then
    print_status "bd installed (Beads integration)"
else
    print_info "bd not found (optional, for Beads integration)"
    print_info "Install from: https://github.com/gastownhall/beads"
fi

# Optional: check gh
if command -v gh &>/dev/null; then
    print_status "gh CLI installed (GitHub integration)"
else
    print_info "gh CLI not found (optional, for GitHub integration)"
    print_info "Install with: brew install gh"
fi

if [[ ${#MISSING[@]} -gt 0 ]]; then
    echo ""
    print_error "Missing critical prerequisites: ${MISSING[*]}"
    exit 1
fi

echo ""

# ============================================================================
# Clone or Update Repository
# ============================================================================

if [[ "$LOCAL_MODE" == true ]]; then
    install_local_clone || exit 1
else
    # Always a fresh clone to avoid divergent history issues, built off to the
    # side so a failure keeps the current install working.
    install_repo_atomically || exit 1
    INSTALL_DIR="$REPO_DIR"
fi

# ============================================================================
# Link
# ============================================================================

# Link pappardelle and idow to ~/.local/bin/
install_shim || exit 1
print_status "Linked 'pappardelle' command globally"

# idow
IDOW_SRC="$INSTALL_DIR/scripts/idow"
if [[ -f "$IDOW_SRC" ]]; then
    if [[ -L "$LOCAL_BIN/idow" || -f "$LOCAL_BIN/idow" ]]; then
        rm "$LOCAL_BIN/idow"
    fi
    ln -s "$IDOW_SRC" "$LOCAL_BIN/idow"
    print_status "Linked idow → $LOCAL_BIN/idow"
else
    print_warning "idow script not found at $IDOW_SRC"
fi

# ============================================================================
# Create Required Directories
# ============================================================================

mkdir -p "$PAPPARDELLE_DIR/repos"
mkdir -p "$PAPPARDELLE_DIR/logs"
mkdir -p "$WORKTREES_DIR"
print_status "Created directories (~/.pappardelle/, ~/.worktrees/)"

# ============================================================================
# Install Skill Scripts
# ============================================================================

install_skill_scripts

# ============================================================================
# Move State Into the Database
# ============================================================================

# Before the plugin install: its hooks only write to a database that exists.
# State an older build kept in files is imported once, and the files deleted.
if "$LOCAL_BIN/pappardelle" --internal-state migrate; then
    print_status "State database ready"
    print_info "Restart any running Pappardelle TUI: one on an older build no longer sees its spaces' state"
else
    print_error "Could not set up the state database"
    exit 1
fi

# ============================================================================
# Install the Plugin
# ============================================================================

# Through the shim, so the cwd's .env and bunfig.toml (the TUI runs these
# from a workspace) cannot redirect which agent configs they edit.
if ! "$LOCAL_BIN/pappardelle" plugin install; then
    print_warning "Could not install the Pappardelle plugin (skills, hooks and MCP tools) for every agent"
    print_info "Retry with: pappardelle plugin install"
fi

if ! "$LOCAL_BIN/pappardelle" mcp install; then
    print_warning "Could not add the Pappardelle MCP server to every agent"
    print_info "Retry with: pappardelle mcp install"
fi

# ============================================================================
# Check PATH
# ============================================================================

echo ""
if [[ ":$PATH:" != *":$LOCAL_BIN:"* ]]; then
    print_warning "$LOCAL_BIN is not in your PATH"
    echo ""
    print_info "Add this to your shell profile (~/.zshrc or ~/.bash_profile):"
    echo ""
    echo "  export PATH=\"\$HOME/.local/bin:\$PATH\""
    echo ""
    print_info "Then reload: source ~/.zshrc"
    echo ""
fi

# ============================================================================
# Done
# ============================================================================

echo ""
print_status "Installation complete!"
echo ""
echo "Commands available:"
echo ""
echo -e "  ${BOLD}pappardelle${NC}           Launch the workspace TUI"
echo ""
echo "Example:"
echo ""
echo "  pappardelle"
echo ""
echo "Configuration:"
echo "  Add a .pappardelle.yml to your repo root."
echo "  See https://github.com/chardigio/pappardelle for the configuration schema."
echo ""
