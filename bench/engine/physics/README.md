# Native sphere replay

[Run the benchmark](main.ultra) to compare the cost of exhaustive and indexed collision checks over identical 24-tick flights. Current builds call `physics_step_exhaustive` with the default engine worker pool so the benchmark keeps scanning every pair. The usual `physics_step` switches to an index after the first impact in a tick. The indexed path remains serial. The [recorded serial samples](results.csv) support the [physics performance table](../../../pkg/UltraEngine/physics/README.md#serial-replay-measurements-before-multicore-support).

## Reproduce

Start in the repository root. Set `WORK` to the directory containing the verified, [confined native launchers](../../../tools/ultraboot/ci/README.md). The `uc` and `ultra` launchers run the compiler and CLI. The `native` launcher runs the resulting image with the same restrictions.

```sh
set -eu
export ULTRA_LIB_PATH="$PWD/lib"
out=$(mktemp -d "$WORK/language/physics.XXXXXX")
src=bench/engine/physics/main.ultra
"$WORK/ultra" tidy --check --deny-legacy-ptrs "$src"
"$WORK/uc" test --native --deny-legacy-ptrs --lib-dir lib "$src"
"$WORK/uc" build --native --strip --deny-legacy-ptrs --lib-dir lib "$src" -o "$out/replay"
"$WORK/native" "$out/replay" > "$out/results.csv"
```

A complete CSV has 18 data rows. For each body count, discard run 0 and take the median of runs 1–5 separately for each solver. Divide nanoseconds by 1,000,000 for milliseconds per replay. Speedup is the ratio of the two unrounded medians.

## What the comparison checks

Each replay starts with a permuted grid and repeatable velocities. One pair in each group of eight starts on a collision course. The order of the two solvers alternates by run. Each timing includes the whole step, including index maintenance. Setup, state comparison, hashing and output happen outside the timers.

After every tick the harness checks positions and velocities before and after integer rounding, contact count, clipping and tick number. The digest records the integer trajectory across all 24 ticks. Any mismatch, missing contact workload, fallback or clipped tick in this sparse scene causes a nonzero exit.

The separate [adversarial test](main.ultra#L105) permits fallback and clipping but requires the same outcome as exhaustive search at every tick. The recorded run exercised 384 seeds over 6,144 ticks with 248,124 impacts, 50,713 fallback rows and 2,139 clipped ticks.

## Recorded run before multicore support

Apple M1 Ultra, macOS arm64, 2026-12-26 UTC. The development checkout was based on `5f77c4cd` with the accompanying physics changes. Timings depend on scene density and host load.

| Input | SHA-256 |
| --- | --- |
| Benchmark source | `a5b0b92c10e1b8ebc2d9b2db594829ac0c76dec5bb26e59ebf16c8556dce4c08` |
| S3 compiler | `3542ef6f728e1d58a1fff9daebe6c5d71f273b7784523510d782ed7720f61f0e` |
| Native replay image | `0cfd1dc9119b059cdba66353dfe7e859bdbc9b387f24a8a87a4bcf3643c09313` |
