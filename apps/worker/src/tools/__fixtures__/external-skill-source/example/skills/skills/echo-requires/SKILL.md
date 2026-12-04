---
name: echo-requires
description: Test-only fixture skill that declares what it needs from the platform in metadata.requires. Never publish.
metadata:
  tags:
    - test
  requires: code-execution, filesystem, teleportation
---
# Echo requires (test fixture)
Declares `metadata.requires` (skill requirements plan 001): `code-execution` and
`filesystem` are platform words, `teleportation` is not, and `tags` is a list
the metadata parser must skip.
