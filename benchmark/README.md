# Offline branching on Microsandbox 0.8.7

This benchmark uses the real Hearth SDK from [PR #14](https://github.com/joshuaisaact/hearth/pull/14) at a26a5cb. All guests run Ubuntu 24.04 with two virtual CPUs. The idle profiles have marker files on disk and tmpfs. The loaded profile also has 512 MiB of random data on tmpfs and 128 MiB on disk.

## Reproduce

Use a disposable x86-64 Linux machine with KVM access, Node 24, several GiB of free space, and a short, private home directory. From the root of this branch run the following commands.

```sh
npm ci --ignore-scripts
npm run build
node benchmark/fork.mjs
```

Each run replaces `benchmark/results.json` with raw samples. GitHub Actions runs each profile on its own host and archives it as `fork-timings-<profile>`. To select one profile locally, pass `512-idle`, `2048-idle` or `2048-loaded`. On an interrupted run, check the disposable home for remaining VM state under `~/.hearth/msb`.

## Measurement

- `fork` calls Hearth's `source.fork()` on a running guest. The API includes full capture, copy-on-write restore and removal of its temporary snapshot.
- `restore` opens a named full checkpoint via `Sandbox.fromSnapshot()`. One checkpoint serves four children from the same parent state.
- The native control calls Microsandbox's own fork. Version 0.8.7 refuses to fork a directly created Hearth VM after `disableNetwork()`. The benchmark captures a verified offline seed, restores it with the SDK inferring the absent network device from the checkpoint and verifies its interfaces and routes. It wraps that same running VM with the compiled Hearth adapter for the other two paths. No host resource inheritance flag is used. This control is specific to the benchmark. It does not change Hearth's runtime policy.
- Each profile excludes a warm-up batch and measures five batches. The methods rotate order within a batch. Children run sequentially. The source remains alive and its marker files stay unchanged.
- API time ends when the child handle is returned. Ready time includes the first successful shell command reading both markers. Each child then checks guest interfaces and routes and overwrites both markers. The parent and subsequent children must still see the originals.
- Batch totals sum the first one, two or four ready times per method and include named checkpoint creation and removal once for reuse. They exclude image pulls, seed preparation and restore, verification after the first command, and child destruction. These are startup costs, not concurrent throughput or guest pause times. Percentiles use nearest ranks, so p95 is the 19th of 20 ordered samples.

## Initial run with separate parents

[First run](https://github.com/joshuaisaact/hearth/actions/runs/51847733179) and [timing summary](https://github.com/joshuaisaact/hearth/actions/runs/51848534555) on a single Ubuntu 24.04 hosted KVM runner, commit 54830e5. Hearth used a freshly created offline guest, as in the SDK example. The native control used a different parent restored from the first checkpoint. The loaded parent's data was already in that checkpoint, which could favor the native path. The second run controls for this.

Ready times give median / p95 in milliseconds over 20 children per method. Batch times give the median of five four-child startup totals in milliseconds.

| Guest | Hearth fork | Restore | Native | 4 forks | 4 restores incl. save/delete | 4 native |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 512 MiB idle | 1204 / 2249 | 558 / 994 | 572 / 675 | 5696 | 3014 | 2320 |
| 2048 MiB idle | 1529 / 1957 | 534 / 1124 | 1406 / 1738 | 6003 | 3008 | 5655 |
| 2048 MiB loaded | 4759 / 4920 | 521 / 4702 | 1161 / 1348 | 18784 | 6312 | 4708 |

A restore median hides the first-use cost. For the loaded guest the five first restores took 4.53–5.07 s. The following 15 took 0.42–0.57 s. Reusing a checkpoint saves work only while the desired parent state stays the same.

## Same-parent comparison

[Controlled run](https://github.com/joshuaisaact/hearth/actions/runs/51848621879) at af8faf1 on Ubuntu 24.04. All three paths in each row share a live parent. The benchmark writes the loaded profile's data **after** preparing the parent. The [CSV](same-parent.csv) also gives first and subsequent restore times, API return times and the first two children in each batch. All figures below are milliseconds, using the same definitions as above.

| Guest | Hearth fork | Restore | Native | 4 forks | 4 restores incl. save/delete | 4 native |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 512 MiB idle | 1942 / 2881 | 430 / 772 | 639 / 1022 | 9110 | 2782 | 2861 |
| 2048 MiB idle | 13171 / 13789 | 700 / 860 | 1012 / 1201 | 51523 | 14837 | 3709 |
| 2048 MiB loaded | 5282 / 5597 | 933 / 1024 | 1325 / 1416 | 19568 | 6716 | 4670 |

Hearth's full checkpoint path took 3.0×, 13.0× and 4.0× the native median in these three jobs. Reusing one named checkpoint cut the four-child total by 66–71% compared with four full forks. This reuse already paid off by child two in every profile in both runs. If the parent changes between children, the shared checkpoint cannot include the new changes.

Compare methods **within** a row. Each profile used a different hosted runner (Xeon 8573C, EPYC 9V74, Xeon 8370C respectively). The 2048 MiB idle job spent a median 11.77 s just creating a named checkpoint, versus 0.31 s in the first run. The runs varied both host and parent preparation. They cannot tell us which caused the difference, or whether an idle guest is inherently faster or slower. The absolute times are not a prediction for a developer workstation.

For independent experiments from a fixed state, save once and reuse. For branching a moving parent, the next experiment should validate native fork on verified offline seeds, including the one-time seed cost, isolation after repeated forks and compatibility with existing snapshots. The benchmark does not establish this as a generally safe replacement for explicit network disablement.
