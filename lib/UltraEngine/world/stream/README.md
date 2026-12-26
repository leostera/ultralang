# Streaming a world

`UltraEngine/world/stream` requests a square of XZ cells around a camera. It keeps a wider band of previously loaded cells resident so that crossing a boundary and coming back can reuse the same entities. Each region is one [prefab](../prefab/README.md) instance in a [world](../scene/README.md).

## Moving across a cell boundary

This example loads up to three regions per call. The catalog uses one beacon prefab everywhere. A larger application can use the requested cell coordinates to select a different asset for each region.

```ultra
use UltraEngine/world/stream

test stream_beacons
  source = world_create 1
  beacon = world_spawn source 0
  world_set_mesh source beacon 2
  world_set_position source beacon 32 6 32
  asset = prefab_capture source beacon

  world = world_create 25
  s = stream_create world 64 1 2
  for frame in 0..3
    count = stream_focus s 0 0 3
    for i in 0..count
      token = stream_ticket s i
      assert_ne (stream_complete s token asset) 0
    end
  end
  assert_eq s.visible 9
  left = stream_root s (-1) 0
  world_update world
  pose = world_pose world left
  assert_eq pose.x (-32)

  assert_eq (stream_focus s 64 0 0) 0
  assert_eq s.visible 6
  assert_eq s.resident 9
  assert_eq (world_mesh world left) WORLD_NO_MESH
  assert_eq (stream_focus s 0 0 0) 0
  assert_eq (stream_root s (-1) 0) left
  assert_eq (world_mesh world left) 2
  assert_eq s.revived 3
end
```

## Request cells

`stream_create world spacing view_radius keep_radius` takes a world with positive capacity, spacing from 1 through 1,048,576 world units, and integer radii satisfying `0 <= view_radius <= keep_radius <= 127`. It returns 0 for invalid input.

`stream_focus s camera_x camera_z budget` takes world coordinates within ±1,073,741,824. It uses floor division on each axis, so X = −1 belongs to cell −1 with spacing 64. The visible square includes cells whose maximum axis distance from the camera cell is at most `view_radius`. This is a spatial selection. The renderer still decides which objects fall inside its frustum.

Each focus call returns the number of newly issued requests, up to the nonnegative budget. Requests start in the center and follow clockwise square rings from the minimum X and Z corner. A zero budget still updates visibility, cancels obsolete requests and evicts distant cells. Invalid arguments return −1 and preserve the previous state.

## Deliver assets

1. Read `stream_ticket s i` for each request from the latest focus call, starting at index zero. The list changes on the next call. Save the stream and token together for outstanding work.
2. Use `stream_x s token` and `stream_z s token` as the signed cell coordinates. Check `stream_valid s token` when necessary because an invalid token and cell zero both read as zero.
3. Load or generate the asset outside the stream. Deliver results on the world’s owning thread. Calls may complete out of order. Do not mutate a world concurrently.
4. `stream_complete s token asset` copies the prefab under a new world root and returns that root’s handle. Its local X and Z offsets are added to the cell origin. No wrapper entity is required. Call `world_update` before reading poses. The renderer can do this as part of submission.
5. `stream_fail s token` reports a failed fetch and permits a retry at the next focus. It returns 1 for a pending token. Stale, cancelled and duplicate completions or failures return 0 without changing the world. A rejected asset, insufficient free world nodes or translation overflow consumes the request, increments `failed` and returns 0.

Pending requests stay valid across focus calls while their cells remain in view. The budget limits new requests per focus. Queue completed assets externally if delivery also needs a per-frame limit. Tokens belong to one stream. Their 47-bit serial never wraps. Once exhausted, the stream stops issuing requests.

## Retention and ownership

`stream_root s cell_x cell_z` returns a live root for a loaded region, including a hidden one, or 0. `stream_visible` takes the same coordinates and returns 1 only for a loaded region in the visible square.

Leaving view hides the region by saving and clearing the mesh keys of its original nodes. Coming back restores those keys and preserves entity handles. Avoid editing hidden mesh keys until reactivation. Leaving the retention square removes the region. `stream_clear s` cancels all requests and releases all residents without resetting counters or the token serial.

Keep region roots at world level. Reparenting a root transfers it out of the stream’s control. The next focus forgets it. A recycled root handle never refers to its replacement. Application-owned subtrees attached beneath a region are detached before eviction, preserving their local coordinates.

The stream allocates `(2*keep_radius+1)^2` slots and one ownership table indexed by world slot. Allow space in the world for all resident prefab nodes, including hidden nodes and unrelated actors. For example, a retention radius of 6 and 16 nodes per prefab can require 2,704 world slots. Focus, delivery and eviction allocate no additional storage. Focus checks the bounded cell table. Subtree walks occur only when a region loads, changes visibility or leaves residency.

## Counters

| Field | Meaning |
| --- | --- |
| `requested` | Requests issued by the latest successful focus call |
| `visible` | Current loaded cells in view |
| `resident` | Current loaded cells, including hidden ones |
| `pending` | Current requests awaiting completion |
| `loaded` | Cumulative successful deliveries |
| `evicted` | Cumulative releases, including clear and invalidated roots |
| `revived` | Cumulative hidden-to-visible transitions |
| `cancelled` | Cumulative pending requests dropped by focus or clear |
| `failed` | Cumulative failed fetches and rejected deliveries |

The stream reconciles external world changes at the next focus. Within the stream, `loaded - evicted` equals `resident`.
