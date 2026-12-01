#!/bin/sh
# pitlane-runas [--net] -- <command> [args...]: run one command as this row's run account, like
# `sudo -n -u <run account> --` (docs/run-accounts.md). Installed as /opt/askalf/pitlane-runas.
exec /usr/bin/node /opt/askalf/pitlane-runas.mjs "$@"
