# Experimental local Microsandbox runtime

Keep Flint as the default for every existing caller. Explicit selection in the SDK and
local shell uses Microsandbox on Node 22+ with an offline Ubuntu guest. No automatic
fallback, remote routing, writable host mount or credential injection. Image pulls
run on the host. The optional package must not be needed by Flint consumers.

Expose command execution, file I/O, streaming PTYs, full named checkpoints, CoW
restore, live forks and explicit disposal. Separate the two snapshot stores. Refuse
a duplicate without destroying the source. Restored clients must open new streams.
Test that RAM and disk state survive and children cannot change the parent.

Keep existing Hearthfiles, Claude integration, daemon sessions, network opt-in,
and Git workflows on their existing paths. Migration depends on measured behavior
and support for interactive workloads.
