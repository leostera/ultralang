# Grid navigation

Use `UltraEngine/navigation` to move an actor across a surface with one height per X,Z cell. X and Z are tile indices. Y is a signed elevation in your scene units. This model supports slopes and steps. Overlapping floors need separate grids and a game-defined transition.

## Close a door and reroute

A clear corridor costs 40. Closing the center door invalidates the current path immediately. The next search takes the upper corridor through Z = 0. Reopening the door restores the short route.

```ultra
use UltraEngine/navigation

test nav_door_readme
  g = nav_create 5 3
  assert_eq (nav_find g 0 1 4 1 0 0) 5
  assert_eq g.total 40
  assert_eq (nav_set g 2 1 0 0) 1
  assert_eq (nav_cell g 0) (-1)
  assert_eq (nav_find g 0 1 4 1 0 0) 7
  assert_eq g.total 60
  assert_eq (nav_z g 3) 0
  assert_eq (nav_set g 2 1 1 0) 1
  assert_eq (nav_find g 0 1 4 1 0 0) 5
end
```

## Build the map

- `nav_create width depth` starts every cell at cost 1 and elevation 0. Each dimension must be 1–1,024, with at most 262,144 cells. Invalid dimensions return zero. Creation reserves about 38 bytes per cell plus the grid header. Editing, searching and reading the route allocate nothing.
- `nav_set g x z cost elevation` returns 1 on success. Cost 0 blocks the cell. Traversable costs range from 1 to 65,535 and elevations from −1,000,000 to 1,000,000. Rejected edits return 0. Rejected and unchanged edits keep the current route. Use this setter for every change so stale routes cannot survive edits.

## Search and follow

`nav_find g sx sz tx tz climb diagonal` returns the waypoint count including start and goal. Zero means invalid input or no route. Use a nonnegative elevation limit for `climb`, applied to both ascent and descent. Set `diagonal` to 0 for four neighbors or 1 for eight. A diagonal requires both side cells to be passable within the climb limit of **both** endpoints.

Entering a cell costs its weight times 10 for an axial step or 14 for a diagonal. The start costs zero. Read the result from `g.total`. [A*](search.ultra) uses Manhattan or octile distance. On equal estimated costs it prefers the cell closer to the goal, then the lower row-major ID.

`nav_search` takes the same arguments with a final maximum number of expansions. It returns `NAV_EXHAUSTED` (−1) if another expansion is required. Check for a **positive** result before moving. Every search replaces the previous path, including failure or exhaustion. Read `g.expanded` for work done. A retry starts over.

Access any waypoint in constant time with `nav_x g i`, `nav_y g i` and `nav_z g i`. For an actor already at waypoint 0, advance to 1 when `g.length > 1`. Invalid indices return −1 for X and Z and `NAV_MISSING_Y` for elevation. `nav_cell g i` gives the same row-major ID as `nav_index g x z`, or −1. Copy a route before another actor reuses the same grid.

## Verification and performance

The [exhaustive cost comparison](lib.ultra#L135) checks every returned step and the optimal cost on 120 seeded maps in both movement modes. Other tests exercise [corner clearance](lib.ultra#L16), [budget exhaustion](lib.ultra#L42) and [costs above 32 bits](lib.ultra#L75).

On an Apple M1 Ultra, the [128 × 128 doorway](lib.ultra#L172) took a median **28.5 µs** for a direct route (128 expansions) and **1.04 ms** for the detour (6,447 expansions). Native `clock_ns` timings cover 64 searches per state after four warmup pairs, excluding map edits and setup. Each cell expands at most once. Search work is O(N log N) in the worst case. The grid clears its visit stamps once every 4,294,967,295 searches, so an expansion budget does not guarantee a wall-clock deadline.
