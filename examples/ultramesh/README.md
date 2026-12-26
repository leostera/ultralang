# UltraMesh

Explore a procedural torus with 1,024 vertices and 2,048 triangles. Click a face to freeze the model. Drag to rotate, toggle wireframe to inspect edges or press Spin to resume.

The inspector shows A, B and C relative to the model center in the rotated view, the unit normal scaled by 1,000 and winding in the screen plane (y grows downward). An orange face can disappear when it turns away or passes behind the surface. The perspective lens projects nearby facets larger. A reciprocal depth buffer and matching face-ID buffer keep picking consistent with rendering.

Run `ultra run examples/ultramesh -- 120` or `ultra test examples/ultramesh --verify-opt` for the replay and picking checks.
