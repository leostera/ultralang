# RFD0036: Typed Pointers (`ptr T`) & Provenance Classes — Cost/Benefit Spike

- **Status:** Draft / Research Spike (`spike/typed-pointers`)
- **Author:** UltraLang Compiler Spike
- **Date:** 2026-12-25
- **Baseline:** `origin/main` (`3ec48bd`, includes Perf Round 8 `c46d186`)

## 1. Motivation

Today UltraLang represents raw addresses as untyped `i64` values (manipulated via `ptr_read_*` / `ptr_write_*`, `bytes_ptr`, `vec_ptr`, `ffi_call`) alongside partially typed `T[]` array parameters (`u8[]`, `u32[]`, `i64[]`) and heap-allocated container handles (`bytes`, `vec`, `map`). While fast on native targets, untyped `i64` pointers discard four facts at function boundaries: (1) non-nullability, (2) pointee element type and alignment, (3) type-based non-aliasing, and (4) memory provenance (stack vs. bump-slab heap vs. foreign FFI).

This RFD specifies a minimal typed-pointer model (`ptr T`) and provenance taxonomy to evaluate—via an opt-in prototype and corpus measurements—whether full typed pointers pay for their token, compiler, and migration costs.

## 2. Type Syntax and Semantics

| Type | Nullability | Alignment | Addressing | Mutability |
|---|---|---|---|---|
| `ptr T` | **Non-null** (guaranteed `!= 0` at entry/construction) | Aligned to `alignof(T)` (`1, 2, 4, 8`) | Element-addressed: `p[i]` and `ptr_add p i` scale `i` by `sizeof(T)` | Mutable |
| `ptr? T` | **Nullable** (`0` permitted; requires null check before dereference) | Aligned to `alignof(T)` when non-null | Same scaling once narrowed non-null | Mutable |
| `const ptr T` | **Not added in v1** (see §2.1) | — | — | — |

### 2.1 Why no `const ptr T` / read-only qualifier in v1?

Adding a `const` qualifier duplicates every helper signature (read-only vs. mutable view of the same buffer), adds significant annotation tokens across `lib/` (~300+ files), and interacts weakly with UltraLang's effect system: UltraLang **already** tracks mutability at the function level via `effects(read)` vs. `effects(read,write)` (`lib/compiler/ir.ultra:15680`). A function declared `effects(read)` cannot write through *any* `ptr T`. If read-only *per-parameter* aliasing proves valuable later, a `ro` parameter attribute is strictly cheaper than viral `const` pointer types.

### 2.2 Explicit Unsafe Escapes

Conversions between `ptr T` and untyped integers or between distinct pointee types are **never implicit** and must use three explicit, greppable intrinsics:

- `ptr_to_i64 p` — strips type/provenance, yielding an `i64` address (for hashing, FFI handles, diagnostics).
- `i64_to_ptr(T, x)` — constructs a `ptr? T` (or `ptr T` after non-null assertion) from an `i64` with `opaque` provenance.
- `ptr_cast(U, p)` — reinterprets `ptr T` as `ptr U` (explicitly disables TBAA non-aliasing between `T` and `U` in the enclosing function; alignment must satisfy `alignof(U) <= alignof(T)` or fail closed).

Every occurrence is counted by `ultrac check` / `bench/index` alongside `raw_ptr`.

## 3. Provenance Classes

Every `ptr T` carries a compile-time provenance class (inferred from origin, optional in annotations):

| Class | Origin | Compiler Assumptions |
|---|---|---|
| `stack` | Address of local `array T N` or stack struct slot | Non-null, aligned, never aliases any `heap`/`foreign` pointer or other distinct `stack` local; **must not escape** past returning frame (enforced by `lifetime.ultra`). Requires no slab mark/reset. |
| `heap` | `alloc T`, `bytes_ptr`/`vec_ptr` interior pointer | Aligned, resides in UltraLang bump slab or active `Alloc`; does not alias `stack` locals or `foreign` pointers. Eligible for call-local slab reclamation if non-escaping. |
| `foreign` | `extern fn` return, `dlsym`/`ffi_call` out-param, OS mmap | External address space; never reclaimed by UltraLang's bump slab; may alias other `foreign` pointers, never aliases fresh `stack` locals. |
| `opaque` | `i64_to_ptr`, `ptr_cast`, mixed phi/join of incompatible classes | Fail-closed: may alias any `heap`/`foreign` pointer of any type; disables TBAA-lite hoisting and slab reclamation. |

### Type-Based Aliasing (TBAA-Lite)

Within a function containing no `ptr_cast` and no `opaque` writes:
- `ptr T` and `ptr U` with `T != U` (excluding `ptr u8`, which may alias any byte representation unless explicitly disjoint, OR strictly disjoint when both are typed scalar pointers in non-cast functions—tested in the spike) do **not** alias.
- A `stack` pointer never aliases any parameter `ptr T`.

## 4. Non-Goals (Explicitly Out of Scope)

- **No borrow checker or lifetime parameters** (`'a`, exclusivity `&mut`, NLL).
- **No garbage collection or reference counting.**
- **No replacement of `bytes`/`vec`/`map` container handles** in user code (they remain growable fat handles; `bytes_as_ptr`/`vec_as_ptr` optionally borrow a typed `ptr u8`/`ptr i64` view).
- **No breaking change to existing `T[]`, `ptr_read_*`, or `lifetime.ultra` verdicts** during the spike.

## 5. Evaluation Criteria (Go / No-Go)

This spike measures 7 optimization hypotheses (indirection removal, non-null guard elision, TBAA-lite load hoisting, bounds-check elision, SIMD vectorization, alignment widening, stack/heap provenance reclamation) against 4 concrete costs (program-facing tokens + unsafe cast count, compile speed + peak RSS, corpus breakage) to choose among:
**(a)** full `ptr T` default, **(b)** `ptr T` at FFI + stdlib internals only, **(c)** targeted compiler micro-optimizations without new pointer types, or **(d)** do not adopt.
