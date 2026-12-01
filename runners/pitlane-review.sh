#!/bin/sh
# pitlane-review < pack: Redline's review of a fix before its push, through the review door
# (docs/run-accounts.md). Exit 0 approve, 1 request changes, 2 no review. Installed as
# /opt/askalf/pitlane-review; askalf/ci's fix lane names it as FIX_REVIEW_VIA.
exec /usr/bin/node /opt/askalf/pitlane-review.mjs "$@"
