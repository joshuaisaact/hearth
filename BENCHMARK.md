# Hearth KVM comparison

Run `bash benchmark/run.sh` from a full clone on a disposable x86-64 Linux host with read/write KVM access, Docker, Node 24, npm, Python with pip, curl, tar, git and e2fsprogs. Use an unprivileged account with a short home path and several GiB free. The script uses temporary VM storage under the home directory and removes it on exit. Docker images and tool caches can persist. Results are written to `benchmark/results.json`.

The Actions job uses one Ubuntu runner for both engines. The workflow mounts an XFS loopback filesystem for both backends and requires working reflinks. Local runs use the home filesystem unless HEARTH_BENCH_ROOT selects a different directory. On this benchmark branch it starts on changes to the benchmark code or workflow. The host must support hardware virtualization. Software emulation is excluded.

## What the numbers mean

- Each guest uses Ubuntu 24.04, two virtual CPUs and 2048 MiB RAM. The kernel, init, agent, disk layout and restore strategy are runtime-specific.
- Firecracker 1.15.0 uses Hearth's pre-Flint SDK from ad51c11, including its file-copy fallback on filesystems without reflinks. Microsandbox 0.8.7 uses full checkpoints with copy-on-write memory restore. This measures what Hearth would experience through these integrations. A tuned Firecracker implementation could use different storage strategies.
- Preparation and image downloads are outside the timing window. The checkpoint sample measures one full capture including source recovery. Treat that single sample as indicative.
- Each backend performs one excluded warm-up and 20 restores in alternating order. Ready time ends only after reading the original contents of both a disk file and a tmpfs file. Each guest changes both files before destruction. The next restore must recover the original values.
- Exec time covers five sequential shell commands per measured VM. Percentiles use nearest ranks. Failed runs are diagnostic only. No throughput, parallel density, full agent reattachment or security claims follow from this test.

Shared runners vary. Repeat on the target machine before making a runtime decision.
