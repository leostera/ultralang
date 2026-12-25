# UltraLang Language-Index Benchmark (d9afee6)

- **Commit:** `d9afee65a1ccf6205370f5c5f26141f5fadc48be`
- **Generated:** 2026-12-25T02:33:37.312Z
- **Host:** darwin/arm64 (Apple M4 Pro, 12 CPUs, Node v26.14.0)
- **Host load avg (1m/5m/15m):** start `10.69 / 7.14 / 7.59` → end `10.79 / 7.22 / 7.61` (busy — timing advisory; quiet threshold <= 6)
- **Upstream suite:** `ParkerrDev/language-index` @ `beebbc30d69048a65f685536baedb0df98af67cc` (96 tasks, 24 families, 160 inputs/task, 5 runs)
- **Rubric C baseline:** same-host (gcc -O3; Apple clang version 21.0.0 (clang-2100.5.3.3))
- **Tokenizer:** approx (regex chunks; run `(cd evals && bun install)` for exact tiktoken)
- **RSS method:** macOS wait4 ru_maxrss
- **Host `suite` binary vs baseline (`3d8619a`):** changed (`16832a368204`)

## Gate Verdict & Advisories

- **Status:** PASS (mode: `local`, timing policy: busy local host: loadavg 1m=10.79 > 6 (inconclusive/advisory))

## Edition 13 Rubric Score (C = 50.00)

| Dimension | Score | vs Baseline |
| --- | ---: | ---: |
| **Index Score (overall)** | **52.69** | -0.09 |
| Time (1/3: wall + CPU) | 50.93 | -0.96 |
| Memory (1/3: peak RSS) | 51.38 | +0.28 |
| Source Tokens (1/3: o200k/cl100k/p50k) | 55.74 | +0.38 |

## Engineering Dimensions & Tradeoffs

| Metric | Value | vs Baseline |
| --- | ---: | ---: |
| Correctness | 96/96 (15,360 outputs) | exact |
| Safety | `check=PASS verify_opt=PASS raw_ptr=0 extern=0 effects=96/96` | checked |
| Total wall time (sum of 96 medians) | 226.66 ms | 0.278x |
| Geomean wall / CPU per task | 2.350 ms / 1.118 ms | 0.290x wall |
| Startup (unscored: `empty` vs C) | 2.154 ms (1424 KiB) vs 2.169 ms (1424 KiB) | unscored |
| Geomean peak RSS (all 96) | 1410.0 KiB | 0.989x |
| Max peak RSS (12 array tasks) | 1424 KiB | 0.989x |
| Kernel tokens (o200k / cl100k / p50k) | 9329 / 9329 / 9329 | 0.973x (-261) |
| Compile time `suite.ultra` (linux-x86_64 / macos-arm64 / wasm) | 5.7 / 5.6 / 5.9 ms | 0.250x (host) |
| `suite.ultra` size (linux-x86_64 / macos-arm64 / wasm) | 22607 B / 35250 B / 25088 B | 0.489x (ELF) |
| `empty.ultra` size (linux-x86_64 / macos-arm64 / wasm) | 759 B / 16722 B / 249 B | 0.978x (ELF) |

## Per-Family Breakdown (24 Families)

| Family | Tasks | Index | Time | Mem | Source | Geomean Wall (ms) | Geomean RSS (KiB) | Geomean o200k |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Number theory | 6 | 51.94 | 51.31 | 51.38 | 53.13 | 2.233 | 1408.0 | 85.8 |
| Recurrences | 6 | 53.25 | 55.56 | 51.38 | 52.80 | 2.208 | 1408.0 | 71.1 |
| Text | 6 | 52.57 | 48.26 | 51.37 | 58.09 | 2.657 | 1418.6 | 84.9 |
| Validation | 6 | 52.55 | 50.24 | 51.37 | 56.04 | 2.295 | 1418.6 | 121.7 |
| Signals | 6 | 53.21 | 51.38 | 51.38 | 56.86 | 2.242 | 1410.7 | 103.6 |
| Subarrays | 6 | 52.99 | 47.92 | 51.38 | 59.66 | 2.451 | 1410.7 | 97.4 |
| Strings | 6 | 51.52 | 46.93 | 51.38 | 56.25 | 2.654 | 1410.7 | 118.1 |
| Dynamic programming | 6 | 52.08 | 50.04 | 51.38 | 54.83 | 2.424 | 1410.7 | 147.0 |
| Checksums | 3 | 51.86 | 51.27 | 51.38 | 52.92 | 2.302 | 1408.0 | 89.0 |
| Bit operations | 3 | 52.27 | 50.86 | 51.38 | 54.58 | 2.228 | 1408.0 | 57.1 |
| Ordering | 3 | 53.13 | 49.88 | 51.38 | 58.13 | 2.323 | 1408.0 | 109.7 |
| Search | 3 | 51.05 | 48.05 | 51.38 | 53.72 | 2.450 | 1408.0 | 81.9 |
| Geometry | 3 | 52.47 | 52.74 | 51.38 | 53.29 | 2.136 | 1408.0 | 117.8 |
| Finance | 3 | 52.91 | 51.70 | 51.38 | 55.66 | 2.158 | 1408.0 | 80.1 |
| Graphs | 3 | 54.92 | 55.08 | 51.38 | 58.31 | 2.275 | 1408.0 | 125.9 |
| Scheduling | 3 | 53.57 | 52.19 | 51.38 | 57.12 | 2.228 | 1408.0 | 85.0 |
| Statistics | 3 | 50.23 | 46.12 | 51.38 | 53.19 | 2.629 | 1408.0 | 82.7 |
| Encoding | 3 | 52.70 | 51.83 | 51.38 | 54.88 | 2.413 | 1408.0 | 79.5 |
| Combinatorics | 3 | 52.90 | 52.07 | 51.38 | 55.25 | 2.462 | 1408.0 | 72.3 |
| Modular arithmetic | 3 | 52.08 | 50.59 | 51.38 | 54.27 | 2.375 | 1408.0 | 53.6 |
| Letters | 3 | 52.42 | 50.69 | 51.38 | 55.20 | 2.224 | 1408.0 | 85.6 |
| State machines | 3 | 53.07 | 50.46 | 51.38 | 57.36 | 2.268 | 1408.0 | 82.9 |
| Filtering | 3 | 52.97 | 53.22 | 51.38 | 54.32 | 2.270 | 1408.0 | 82.0 |
| Histograms | 3 | 55.77 | 53.92 | 51.38 | 62.01 | 2.271 | 1408.0 | 95.1 |

## 12 `array i64 257` Tasks (RSS Watchlist)

| # | Task | Family | Wall (ms) | CPU (ms) | Peak RSS (KiB) | vs Base RSS | C RSS (KiB) | Index | Tokens (o200k) |
| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 42 | `lis` | Dynamic programming | 2.668 | 1.356 | 1408 | -16 KiB | 1488 | 52.12 | 136 |
| 44 | `coins` | Dynamic programming | 2.414 | 1.148 | 1408 | -16 KiB | 1488 | 49.90 | 175 |
| 47 | `edit` | Dynamic programming | 2.665 | 1.308 | 1424 | -16 KiB | 1504 | 51.36 | 262 |
| 54 | `insertion` | Ordering | 2.254 | 1.074 | 1408 | -16 KiB | 1488 | 52.07 | 146 |
| 56 | `select_k` | Ordering | 2.607 | 1.234 | 1408 | -16 KiB | 1488 | 53.10 | 113 |
| 66 | `components` | Graphs | 2.183 | 1.109 | 1408 | -16 KiB | 1488 | 55.34 | 170 |
| 67 | `reach` | Graphs | 2.294 | 1.215 | 1408 | -16 KiB | 1488 | 54.73 | 121 |
| 68 | `max_degree` | Graphs | 2.350 | 1.202 | 1408 | -16 KiB | 1488 | 54.70 | 97 |
| 80 | `partition` | Combinatorics | 2.560 | 1.499 | 1408 | -16 KiB | 1488 | 54.37 | 102 |
| 93 | `unique` | Histograms | 2.196 | 0.981 | 1408 | -16 KiB | 1488 | 56.42 | 94 |
| 94 | `mode` | Histograms | 2.322 | 1.005 | 1408 | -16 KiB | 1488 | 55.96 | 109 |
| 95 | `collisions` | Histograms | 2.297 | 1.036 | 1408 | -16 KiB | 1488 | 54.93 | 84 |
