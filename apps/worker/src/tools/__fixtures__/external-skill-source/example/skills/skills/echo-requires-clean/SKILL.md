---
name: echo-requires-clean
description: Test-only fixture skill whose metadata.requires words are all in the platform vocabulary. Never publish.
metadata:
  requires: filesystem, messaging
---
# Echo requires, clean (test fixture)
Every word in `metadata.requires` is recognised, so the resolution is clean and the
platform records that it resolved them (skill requirements plan 001).
