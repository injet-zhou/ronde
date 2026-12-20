---
name: verify-inbox
description: Check unread counts and inbox appearance using the actual module and palette.
---

Run the badge function on zero, 1, 99, 100 and 1200. Confirm that it hides zero and preserves two-digit counts. For changes to the inbox palette, check the accent and run `node inbox.mjs` to compare the rendered SVG for 42 unread messages with the exact selected sample. Keep the inbox title and the badge behavior.
