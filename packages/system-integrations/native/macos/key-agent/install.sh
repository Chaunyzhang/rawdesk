#!/bin/bash

# A key-only install has no versions directory. A full install can be
# interrupted after selecting current but before retiring the bootstrap.
pending_first_install() {
    local root=$1
    [[ -d "$root/versions" ]] && {
        [[ ! -e "$root/current" && ! -L "$root/current" ]] ||
            [[ -e "$root/bootstrap/bin/RawDeskUpdater" || -L "$root/bootstrap/bin/RawDeskUpdater" ]]
    }
}

if [[ ${BASH_SOURCE[0]} != "$0" ]]; then return; fi
set -euo pipefail
umask 077

usage() {
    echo 'Usage: install.sh first-install|install|resume|maintain|reinstall INSTANCE ABS_ROOT owner/repo FULL_COMMIT [system|simulated [LOCAL_GIT_DIRECTORY]]' >&2
    exit 2
}
[[ $# -ge 5 && $# -le 7 ]] || usage
mode=$1 instance=$2 root=$3 repository=$4 commit=$5 backend=${6:-system}
script=$0
[[ $script == /* ]] || script="$PWD/$script"
case "$mode" in first-install|install|resume|maintain|reinstall) ;; *) usage ;; esac
[[ $repository =~ ^[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+$ && $repository != *.git &&
   $repository != */. && $repository != */.. && $commit =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || usage
case "$backend" in system|simulated) ;; *) usage ;; esac
# Swift's target-info probe needs an ASCII temporary path, including for a
# direct install or maintenance command launched from a user-selected volume.
instance_tag=$(printf %s "$instance" | /usr/bin/shasum -a 256 | /usr/bin/cut -c1-12)
scratch=$(/usr/bin/mktemp -d "/private/tmp/rd-i-$instance_tag.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
export TMPDIR="$scratch"
src="$scratch/source"
source_repo="https://github.com/$repository.git"
local_source=
if [[ $# == 7 ]]; then
    source_repo=$(cd "$7" && pwd -P)
    local_source=$source_repo
    origin=$(/usr/bin/git -C "$source_repo" remote get-url origin)
    case "$origin" in https://github.com/*) slug=${origin#https://github.com/} ;;
        git@github.com:*) slug=${origin#git@github.com:} ;;
        ssh://git@github.com/*) slug=${origin#ssh://git@github.com/} ;; *) usage ;; esac
    [[ $(echo "${slug%.git}" | /usr/bin/tr '[:upper:]' '[:lower:]') == "$repository" ]] || usage
fi
cd "$scratch"
if [[ $mode == first-install ]]; then
    [[ $(node -p 'process.versions.node.split(".")[0]') == 24 ]] || { echo 'Expected Node 24' >&2; exit 1; }
fi
/usr/bin/git init -q "$src"
GIT_TERMINAL_PROMPT=0 /usr/bin/git -C "$src" fetch -q --no-tags --depth=1 "$source_repo" "$commit"
/usr/bin/git -C "$src" -c advice.detachedHead=false checkout -q --detach FETCH_HEAD
[[ $(/usr/bin/git -C "$src" rev-parse 'HEAD^{commit}') == "$commit" ]]
tree=$(/usr/bin/git -C "$src" rev-parse 'HEAD^{tree}')
[[ $(/usr/bin/git -C "$src" write-tree) == "$tree" && -z $(/usr/bin/git -C "$src" status --porcelain --untracked-files=all) ]]
native="$src/packages/system-integrations/native/macos"
agent_pkg="$native/key-agent"
template="$agent_pkg/Resources/RawDeskKeyAgent.plist"
export CLANG_MODULE_CACHE_PATH="$scratch/clang"
build() {
    local pkg=$1 product=$2
    shift 2
    local opts=(--package-path "$pkg" --scratch-path "$scratch/build-$product" --cache-path "$scratch/cache"
        --config-path "$scratch/config" --security-path "$scratch/security" --manifest-cache none
        -Xswiftc -module-cache-path -Xswiftc "$scratch/modules" -c release)
    /usr/bin/xcrun swift build "${opts[@]}" --product "$product" "$@" >&2 || return $?
    local bin
    bin=$(/usr/bin/xcrun swift build "${opts[@]}" --show-bin-path) || return $?
    echo "$bin/$product"
} </dev/null
adhoc() {
    /usr/bin/codesign --force --sign - --timestamp=none --options runtime --identifier "$2" "$1"
    /usr/bin/codesign --verify --strict "$1"
}
installer=$(build "$agent_pkg" RawDeskKeyInstall)
adhoc "$installer" com.rawdesk.keyinstall
"$installer" layout "$scratch/layout.json" "$scratch/RawDeskInstance.swift" "$instance" "$root" auto "$backend" "$repository" "$commit" "$tree"
root=$(/usr/bin/plutil -extract root raw -o - "$scratch/layout.json")
helper="$root/bin/rawdesk-dev-keychain"
password="$root/test-keychain.password"
chain="$root/Library/Keychains/test.keychain-db"
present() { [[ -e "$1" || -L "$1" ]]; }
print_resume_command() {
    if ! pending_first_install "$root" || ! present "$root/bootstrap/bin/RawDeskUpdater"; then return 0; fi
    echo 'After fixing the error, resume this instance with this command' >&2
    printf '  %q %q %q %q %q %q %q' "$script" resume "$instance" "$root" "$repository" "$commit" "$backend" >&2
    if [[ -n $local_source ]]; then printf ' %q' "$local_source" >&2; fi
    printf '\n' >&2
}
check_fresh_files() {
    local part
    for part in bin/RawDeskKeyAgent updater-installation.json key-agent.cdhash build-public-key.x963 owner-control.json device-key.sha256 bootstrap/bin/RawDeskUpdater; do
        if present "$root/$part"; then
            echo "Existing installation ($part). Select resume, maintain or reinstall explicitly." >&2
            print_resume_command
            return 1
        fi
    done
}
preflight_done=false
if [[ $instance != prod ]]; then
    # Serialize the shell preparation across all installation modes. Task-36
    # acquires its own key-install.lock inside each preflight/install operation.
    mkdir -p "$root"
    exec 9< "$root"
    /usr/bin/perl -MFcntl=:flock -e 'flock(STDIN, LOCK_EX) or die "Lock instance directory: $!"' <&9
    if [[ $mode == first-install ]]; then
        check_fresh_files
        if present "$chain"; then
            "$installer" preflight "$scratch/layout.json"
            preflight_done=true
            present "$password" || { echo 'Existing test keychain has no saved password' >&2; exit 1; }
        fi
    fi
    if [[ $mode == first-install ]] || { [[ $mode != install ]] && present "$password"; }; then
        ipc="$agent_pkg/Sources/KeyAgentIPC"
        /usr/bin/xcrun clang -std=c17 -O2 -Wno-deprecated-declarations "-DRAWDESK_DEV_ID=\"$instance\"" \
            -I "$ipc/include" "$agent_pkg/dev-keychain.c" "$ipc/paths.c" -framework Security -framework CoreFoundation -o "$scratch/helper"
        # Honour native maintenance/signing operations as well as other shell callers.
        [[ ! -L "$root/key-install.lock" ]] || { echo 'Invalid installation lock' >&2; exit 1; }
        exec 8<> "$root/key-install.lock"
        /usr/bin/perl -MFcntl=:flock -e 'flock(STDIN, LOCK_EX | ($ARGV[0] eq "first-install" ? LOCK_NB : 0)) or die "Installation in progress: $!"' "$mode" <&8
        if [[ $mode == first-install ]]; then check_fresh_files; fi
        mkdir -p "$root/bin" "$root/Library/Keychains"
        password_file= helper_file=
        trap 'rm -f -- "${password_file:-}" "${helper_file:-}"; rm -rf -- "$scratch"' EXIT
        if ! present "$password"; then
            password_file=$(mktemp "$root/.test-keychain.XXXXXXXX")
            /usr/bin/openssl rand -hex 32 > "$password_file"
            /bin/mv -n "$password_file" "$password"
            [[ ! -e $password_file ]]
        fi
        helper_file=$(mktemp "$root/bin/.dev-keychain.XXXXXXXX")
        /bin/cp "$scratch/helper" "$helper_file"
        /bin/chmod 0700 "$helper_file"
        /bin/mv -f "$helper_file" "$helper"
        if [[ $mode == first-install ]]; then "$helper" prepare; fi
        exec 8<&-
        /usr/bin/plutil -insert Program -string "$helper" "$template"
    elif [[ $mode != install ]]; then
        # Task-36 also supports manually provisioned test chains. Preserve that
        # path, but never downgrade a registered unlock job if its password was lost.
        for plist in "$root"/com.rawdesk.keyagent.*.plist; do
            if [[ -x $helper ]] || { [[ -f $plist ]] && [[ $(/usr/bin/plutil -extract Program raw -o - "$plist" 2>/dev/null) == "$helper" ]]; }; then
                echo 'Managed test keychain has no saved password' >&2; exit 1
            fi
        done
    fi
fi
if [[ $preflight_done == false && ( $mode == install || $mode == first-install ) ]]; then
    "$installer" preflight "$scratch/layout.json" || {
        status=$?
        if [[ $mode == first-install ]]; then print_resume_command; fi
        exit "$status"
    }
fi
finish_first_install() {
    local build_path=$PATH status
    if [[ $instance != prod ]]; then exec 9<&-; fi
    if [[ -n $local_source ]]; then
        # The bootstrap fetches its registered slug. Resolve that URL to the same
        # explicitly selected local repository for this first build only.
        mkdir "$scratch/local-tools"
        printf '#!/bin/bash\nexec %q -c %q "$@"\n' /usr/bin/git \
            "url.$local_source.insteadOf=https://github.com/$repository.git" > "$scratch/local-tools/git"
        chmod 0700 "$scratch/local-tools/git"
        build_path="$scratch/local-tools:$PATH"
    fi
    PATH="$build_path" "$root/bootstrap/bin/RawDeskUpdater" first-install "$instance" "$repository" "$commit" || {
        status=$?
        print_resume_command
        return "$status"
    }
    local node="$root/current/runtime/bin/node" launchd="$root/current/apps/supervisor/target/src/launchd.js"
    local launch_template=apps/supervisor/resources/macos/LaunchAgent.plist
    "$node" "$launchd" install "$instance" "$root" "$src/$launch_template" || {
        status=$?
        printf 'The first version is selected. After fixing the launchd error, save %s from %s at %s as LaunchAgent.plist and run\n' \
            "$launch_template" "$source_repo" "$commit" >&2
        printf '  %q %q install %q %q ./LaunchAgent.plist\n' "$node" "$launchd" "$instance" "$root" >&2
        return "$status"
    }
}
if [[ $mode == resume ]]; then
    "$installer" resume "$scratch/layout.json" "$template"
    if pending_first_install "$root"; then finish_first_install; fi
    exit
fi
cp "$scratch/RawDeskInstance.swift" "$native/updater/Sources/RawDeskUpdater/RawDeskInstance.swift"
bootstrap=$(build "$native/updater" RawDeskUpdater -Xswiftc -DRAWDESK_EMBEDDED_INSTANCE)
"$installer" embed "$scratch/layout.json" "$bootstrap" "$scratch/instance.json" "$agent_pkg/Sources/RawDeskKeyAgent/Embedded.swift"
if [[ $backend == simulated ]]; then
    agent=$(build "$agent_pkg" RawDeskKeyAgent -Xswiftc -DRAWDESK_SIMULATED)
else
    agent=$(build "$agent_pkg" RawDeskKeyAgent)
fi
"$installer" seal "$agent"
if [[ $mode == maintain ]]; then
    "$installer" maintain "$scratch/instance.json" "$agent" "$template"
elif [[ $mode == first-install ]]; then
    mkdir -p "$root/versions"
    "$installer" install "$scratch/instance.json" "$agent" "$bootstrap" "$template" || {
        status=$?
        print_resume_command
        exit "$status"
    }
    finish_first_install
else
    "$installer" "$mode" "$scratch/instance.json" "$agent" "$bootstrap" "$template"
fi
