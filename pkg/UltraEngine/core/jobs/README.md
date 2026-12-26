# CPU jobs

Large calls to `aa_apply`, `bloom_apply`, `skin_update` and `physics_step` share a lazy pool on the engine thread. Existing calls pick up parallelism by declaring `effects(io,state)` up the call chain. The corresponding `_serial` functions retain narrower effects. Small images, skeletons and worlds stay inline. See the [scaling benchmark](../../../../bench/engine/scaling/) and [RFD 0052](../../../../docs/rfds/RFD0052-cpu-jobs.md).

## Split a range

```ultra
use UltraEngine/core/jobs

fn double_values (data:ptr i64, lo, hi) effects(write)
  for i in lo..hi
    data[i] *= 2
  end
  return 1

fn main () effects(io,state)
  data = array i64 100001
  for i in 0..100001
    data[i] = i
  end
  ok = jobs_parallel 100001 1024 (fn_ref double_values) data
  if !(jobs_shutdown); return 2; end
  return if ok && data[100000] == 200000 then 0 else 1 end
```

Use a nonnegative count up to 2,147,483,647 and a positive grain. Each callback receives its borrowed context and a half-open interval. Handle arbitrary lengths, including the whole interval when running inline. An empty interval succeeds without a call. Return nonzero for success. A false result fails the batch after the other callbacks drain. Writes are visible at return. Stage results yourself if partial failure needs rollback.

Only one owner thread may submit, reconfigure or close a pool. Give independent owners separate pools with `jobs_create n`, `jobs_run pool count grain callback context` and `jobs_close pool`. Do not submit recursively. Use a matching three-argument function reference, preallocate scratch on the owner, read only stable inputs and write disjoint output ranges. Avoid allocations, global state, blocking and escaping references in workers. The indirect call interface cannot enforce ownership or check the signature of a raw function reference.

## Choose the CPU budget

Call `jobs_configure n` between batches to change the default and release previous workers. Zero selects the reported CPU count up to 64. Positive budgets include the submitting thread and are capped at that limit. One forces inline operation. Inspect `jobs_default` to start the pool explicitly. Call `jobs_shutdown` when the engine stops. On Darwin, extra lanes sleep on a condition variable. Other threaded runtimes use bounded spawn and join per batch. Single-lane hosts, including current browser examples, run inline.

`pool.lanes` counts available lanes. `pool.used` counts lanes that processed work in the most recent run. `pool.peak` is the highest such count over the lifetime of the pool. Neither measures physical core occupancy. `waves`, `chunks_done` and `migrations` accumulate dispatches, completed chunks and chunks taken from a different lane.

## Order dependent work

Create a graph with `g = jobs_graph`. Each `jobs_add g prerequisites callback context` returns one bit, or zero for an invalid dependency, a full or running graph, or a missing callback. Use zero prerequisites for roots and combine earlier bits with `|` for joins. At most 63 nodes fit. Keep all contexts alive for each execution. A stage receives its context and the interval [0, 1).

`jobs_execute pool g` runs independent stages together, waiting for each entire wave before starting dependents. If one fails, no later wave starts. `g.completed` counts stages in fully successful waves. The owner can run the same graph again after success or failure.
