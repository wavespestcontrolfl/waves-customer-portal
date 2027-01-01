#!/bin/bash
# Sets up a Claude cloud machine for the portal and the website. Each account's environment runs it with the one line in
# docs/claude-cloud-setup.md, from the folder above the repositories.
# Node 26 (the portal's version) as the default, then each repo's packages.
# Never stops a session: if a step fails, the stock Node stays in place. Public, so no keys here.
. /opt/nvm/nvm.sh
if nvm install 26 >/dev/null; then
  bin="$(dirname "$(nvm which 26)")"
  mkdir -p /root/.local/bin
  for t in node npm npx; do ln -sfn "$bin/$t" "/root/.local/bin/$t"; done
  echo 'export PATH=/root/.local/bin:$PATH' > /etc/profile.d/zz-node26.sh
  export PATH="/root/.local/bin:$PATH"
  for repo in waves-customer-portal wavespestcontrol-astro; do
    if [ -d "$repo" ]; then
      (cd "$repo" && npm ci --no-audit --no-fund) || echo "$repo: npm ci failed; run it in the session"
    fi
  done
fi
# A chat with several repos skips each repo's own checks (hooks), so run the portal's from the user settings.
# A chat with one repo runs its own, so there the wrapper does nothing.
if [ -f waves-customer-portal/.claude/settings.json ]; then
  mkdir -p /root/.claude
  cat > /root/.claude/portal-hook.sh <<'HOOK'
#!/bin/bash
# Runs one portal check, given as $1. Outside a repo, it checks the portal.
portal="$(cat /root/.claude/portal-path)"
[ -e "$CLAUDE_PROJECT_DIR/.git" ] && exit 0
[ -d "$portal/scripts" ] || exit 0
input="$(cat)"
dir="$(jq -r '.cwd // empty' <<<"$input")"
git -C "${dir:-/}" rev-parse --git-dir >/dev/null 2>&1 || input="$(jq -c --arg d "$portal" '.cwd = $d' <<<"$input")"
export CLAUDE_PROJECT_DIR="$portal" WAVES_PORTAL_HOOK=1
bash -c "$1" <<<"$input"
HOOK
  chmod +x /root/.claude/portal-hook.sh
  echo "$PWD/waves-customer-portal" > /root/.claude/portal-path
  user=/root/.claude/settings.json
  [ -s "$user" ] || echo '{}' > "$user"
  jq --slurpfile p waves-customer-portal/.claude/settings.json '.hooks = ($p[0].hooks
    | (.. | objects | select(.type? == "command") | .command) |= "/root/.claude/portal-hook.sh " + @sh)' \
    "$user" > "$user.new" && mv "$user.new" "$user" || echo "portal checks were not set up"
  # The machine is saved and reused for about two days. agent-fresh-check.js reads this to see that what was set up is old.
  for file in scripts/cloud-setup.sh .claude/settings.json; do
    echo "$(git -C waves-customer-portal hash-object "$file") $file"
  done > /root/.claude/cloud-setup-version
fi
exit 0
