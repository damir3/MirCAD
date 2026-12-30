#!/bin/sh
set -eu

if git config --get core.hooksPath >/dev/null; then
    echo 'Custom core.hooksPath detected. Call .githooks/commit-msg "$1" from your existing commit-msg hook.' >&2
    exit 1
fi

hook=$(git rev-parse --git-path hooks/commit-msg)
mkdir -p "$(dirname "$hook")"
if [ -e "$hook" ] || [ -L "$hook" ]; then
    if grep -qxF '# MirCAD commit-msg wrapper' "$hook"; then
        exit 0
    fi
    if [ -e "$hook.local" ] || [ -L "$hook.local" ]; then
        echo "Cannot preserve existing hook: $hook.local already exists" >&2
        exit 1
    fi
    mv "$hook" "$hook.local"
fi

cat > "$hook" <<'HOOK'
#!/bin/sh
# MirCAD commit-msg wrapper
set -eu
if [ -x "$0.local" ]; then
    "$0.local" "$@"
fi
# Older branches may predate the style check.
if [ -f .githooks/commit-msg ]; then
    exec sh .githooks/commit-msg "$1"
fi
HOOK
chmod +x "$hook"
