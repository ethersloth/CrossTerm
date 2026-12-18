#!/usr/bin/env bash
set -euo pipefail

binary="${1:?pass SshConnectionTest path}"
fixture_dir="$(mktemp -d /tmp/crossterm-ssh-fixture.XXXXXX)"
sshd_pid=""
cleanup() {
    status=$?
    if [[ "$status" -ne 0 && -f "$fixture_dir/sshd.log" ]]; then
        cat "$fixture_dir/sshd.log" >&2
    fi
    if [[ -n "$sshd_pid" ]]; then
        kill "$sshd_pid" 2>/dev/null || true
        wait "$sshd_pid" 2>/dev/null || true
    fi
    rm -rf "$fixture_dir"
}
trap cleanup EXIT

port=22222
sshd_binary="$(command -v sshd)"
ssh-keygen -q -t ed25519 -N '' -f "$fixture_dir/host_key"
ssh-keygen -q -t ed25519 -N '' -f "$fixture_dir/wrong_host_key"
ssh-keygen -q -t ed25519 -N '' -f "$fixture_dir/user_key"
cp "$fixture_dir/user_key.pub" "$fixture_dir/authorized_keys"
chmod 600 "$fixture_dir/authorized_keys"

cat > "$fixture_dir/sshd_config" <<EOF
Port $port
ListenAddress 127.0.0.1
HostKey $fixture_dir/host_key
PidFile $fixture_dir/sshd.pid
AuthorizedKeysFile $fixture_dir/authorized_keys
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
StrictModes no
AllowUsers $(id -un)
LogLevel ERROR
EOF

for variant in known wrong; do
    if [[ "$variant" == known ]]; then
        host_key="$fixture_dir/host_key.pub"
    else
        host_key="$fixture_dir/wrong_host_key.pub"
    fi
    awk -v host="[127.0.0.1]:$port" '{ print host, $1, $2 }' "$host_key" > "$fixture_dir/$variant.hosts"
    cat > "$fixture_dir/$variant.config" <<EOF
Host 127.0.0.1
    UserKnownHostsFile $fixture_dir/$variant.hosts
    GlobalKnownHostsFile /dev/null
    StrictHostKeyChecking yes
    BatchMode yes
    IdentitiesOnly yes
    LogLevel ERROR
EOF
done

"$sshd_binary" -t -f "$fixture_dir/sshd_config"
"$sshd_binary" -D -f "$fixture_dir/sshd_config" -E "$fixture_dir/sshd.log" &
sshd_pid=$!
sleep 0.5

"$binary" "$port" "$fixture_dir/user_key" "$fixture_dir/known.config" expected-success
"$binary" "$port" "$fixture_dir/user_key" "$fixture_dir/wrong.config" expected-reject
