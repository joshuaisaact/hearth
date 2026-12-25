#!/usr/bin/env bash
# Use a disposable x86-64 Linux host with Docker, Node 24, Python, curl and e2fsprogs.
set -euo pipefail
cd "$(dirname "$0")"
[[ $(uname -m) == x86_64 && -r /dev/kvm && -w /dev/kvm ]] || {
  echo 'A Linux x86-64 host with read/write access to /dev/kvm is required.' >&2
  exit 1
}
bench=$PWD
work=$(mktemp -d "${HEARTH_BENCH_ROOT:-$HOME}/hb.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/fc"
git -C .. archive ad51c113027e974193ee3c5b5d75b850e81a68bf | tar -x -C "$work/fc"
npm ci --ignore-scripts --no-audit --no-fund
cd "$work/fc"
ln -s "$bench/node_modules" node_modules
# Drain console output during boot and observe early vsock rejections on API errors.
sed -i '/let stderrBuf = "";/a\  proc.stdout?.on("data", data => console.log(data.toString()));' src/{vm/snapshot,sandbox/sandbox}.ts
sed -i '/const agentConnected = agent.waitForConnection/a\  void agentConnected.catch(() => {});' src/{vm/snapshot,sandbox/sandbox}.ts
node_modules/.bin/tsc --module nodenext --target es2022 --strict --skipLibCheck --rootDir src --outDir dist src/sandbox/sandbox.ts
python3 -m pip install --disable-pip-version-check --target "$work/tools" ziglang==0.15.2
(cd agent && "$work/tools/ziglang/zig" build -j2)
cd "$work"
mkdir -p .hearth/{bin,bases} root
curl -fsSL --retry 3 https://github.com/firecracker-microvm/firecracker/releases/download/v1.15.0/firecracker-v1.15.0-x86_64.tgz -o fc.tgz
echo '00cadf7f21e709e939dc0c8d16e2d2ce7b975a62bec6c50f74b421cc8ab3cab4  fc.tgz' | sha256sum -c -
tar xzf fc.tgz
install release-v1.15.0-x86_64/firecracker-v1.15.0-x86_64 .hearth/bin/firecracker
bucket=https://s3.amazonaws.com/spec.ccfc.min
kernel=firecracker-ci/v1.15/x86_64/vmlinux-6.1.155
echo "$kernel"
curl -fsSL --retry 3 "$bucket/$kernel" -o .hearth/bases/vmlinux
sha256sum .hearth/bases/vmlinux
# Same Ubuntu userspace, with only the runtime-specific agent and init added.
docker pull ubuntu:24.04
cid=$(docker create ubuntu:24.04)
docker export "$cid" | tar --no-same-owner -xf - -C root
docker rm "$cid"
install fc/agent/zig-out/bin/hearth-agent root/usr/local/bin/
cat > root/sbin/init <<'INIT'
#!/bin/sh
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t devtmpfs devtmpfs /dev
mkdir -p /dev/pts /dev/shm
mount -t devpts devpts /dev/pts
mount -t tmpfs tmpfs /dev/shm
mount -t tmpfs tmpfs /tmp
mount -t tmpfs tmpfs /run
exec /usr/local/bin/hearth-agent
INIT
chmod +x root/sbin/init
mkfs.ext4 -q -F -d root .hearth/bases/ubuntu-24.04.ext4 512M
export HOME=$work MSB_HOME=$work/msb
cd "$bench"
if ! node compare.mjs; then
  find "$MSB_HOME" -name 'runtime.log' -exec tail -20 {} \; | cut -c1-400 | sed 's/^/MSB: /'
  exit 1
fi
