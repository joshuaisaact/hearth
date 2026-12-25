# Experimental local Microsandbox runtime

Keep Flint as the default for every existing caller. Explicit selection in the SDK and
local shell uses Microsandbox on Node 22+ with an offline Ubuntu guest. No automatic
fallback, remote routing, writable host mount or credential injection. Image pulls
run on the host. The optional package must not be needed by Flint consumers.

Expose command execution, file I/O, streaming PTYs, full named checkpoints, CoW
restore, live forks and explicit disposal. Separate the two snapshot stores. Refuse
a duplicate without destroying the source. Restored clients must open new streams.
Test that RAM and disk state survive and children cannot change the parent.

Prepare a clean base with networking explicitly disabled on the first request for
each guest memory size. Key the internal cache by base version, SDK, image, host
platform, architecture, CPU count and memory. Exclude bases from the named
checkpoint API. Concurrent calls share preparation and each gets a private restore.

Microsandbox 0.8.7 rejects native forks of directly created offline guests. Use
the captured hardware layout when restoring a full local checkpoint. Check the
manifest and checkpoint identity before restore. Refuse network resources and
virtio network devices, incompatible base geometry and missing device metadata.
Check the local runtime reports networking disabled for every seed, restore
and native child. Destroy an unverified VM. Never request host resource
inheritance or retry a failed native fork with a weaker policy.

Keep existing Hearthfiles, Claude integration, daemon sessions, network opt-in,
and Git workflows on their existing paths. Migration depends on measured behavior
and support for interactive workloads.
