# RFD 0054 · Functions that belong to a type

## Decision

A function can belong to a type, and the constructs of the language call the functions of a type that has them.

```
struct Money
  cents:i64
end

fn Money.add (self, b:Money) -> Money effects(alloc)
  Money.new (self.cents + b.cents)

fn Money.cmp (self, b:Money) effects(read)
  self.cents - b.cents
```

`Money.add a b`, `a.add b` and `a + b` are the same direct call. `self` as the first parameter has the type before the dot. A type is a struct, an enum, `str`, `bytes`, `vec`, `map` or `f64`.

A program's structs and enums work with the language when their type has these functions:

| Construct | Call |
|---|---|
| `a + b`, `a - b`, `a * b`, `a / b`, `a % b`, `-a` | `add`, `sub`, `mul`, `div`, `mod`, `neg` |
| `a == b`, `a != b`, `assert_eq a b` | `eq`, when both have the type; `a == 0` still asks whether `a` is missing |
| `a < b`, `<=`, `>`, `>=`, `vec_sort` | `cmp`, which returns a negative number, 0 or a positive one |
| `a[i]`, `a[i] = x` | `at`, `put`; the index can have any type |
| `"{a}"`, `println a`, a failed `assert_eq` | `text` |
| `for x in a`, `for i, x in a` | `each`: a fiber, or a function that returns something to loop over |

`x += y` is `x = x + y`. Without the function, the construct is an error that names the function to write. The one exception is `==`, which compares two references.

## Why this form

The question was how a new type can fit the constructs that exist, without a feature for each kind of data. The rule is one sentence, needs no declaration that a type "implements" something, and adds no new keyword.

* No traits, interfaces or generic bounds. A construct looks up one name in one type. Nothing is searched, inferred or instantiated, so a call costs the compiler one map lookup.
* No dynamic dispatch. Every call is a direct call.
* The effects of the function count. `a + b` that allocates needs `alloc` in the clause of the caller, so an operator hides no work.
* Only the program's own types take part in operators. `fn str.shout (self)` is fine, but nobody can change what `+` or `==` means for text or numbers.
* A field and a function of a type cannot share a name, and neither can two functions.

`Money._round` is private to its module, like any name with one leading underscore. The other functions of a type are as visible as the type.

## Sorting

`vec_sort` calls `cmp` directly. The compiler holds one stable merge sort written in Ultra and copies its code for each type that a program sorts, with the calls replaced. The same copy with a comparison of bytes sorts `Vec<str>` and `Vec<bytes>`, which used to be an error. A program that only sorts numbers gets none of this code.

## Measurements

M1 Ultra, one core, `clock_ns` around the sort, three runs, the machine under other load:

| Sort | Time |
|---|---|
| 1,000,000 structs with `cmp` | 107 to 111 ms |
| the same data with C's `mergesort` and a function pointer, `-O2` | 165 to 178 ms |
| 1,000,000 `i64`, the built-in sort | 70 to 74 ms |

Compiling the compiler takes 0.3% more instructions (13.25 to 13.30 billion).

To see what the form saves in source, a script rewrote the functions whose first parameter is a struct or enum of the program and whose names share a prefix, such as `queue_push q x` to `q.push x`, in all 90 examples and packages. Counted with `o200k_base`, 1,226,708 tokens became 1,218,367, or 0.68% less: 3.2% in `ultrajq`, 1.8% in UltraEngine, nothing in 59 programs without such functions. The hand-written merge sorts in `ultrafind`, `ultrasql`, `ultrajq` and `ultramodel` are not counted.

## Not decided here

The same rule could name the functions of the language itself: `v.push x` for `vec_push v x`, `Fiber.new f` for `fiber_new f`. That measures 0.59% fewer tokens over the same programs. It should replace the old names, not add a second spelling, and the compiler's own source can only change once the pinned bootstrap compiler accepts the new form.
