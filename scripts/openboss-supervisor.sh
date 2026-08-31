#!/bin/sh
# OpenBoss center supervisor (launchctl-managed): respawns ./bin/boss serve
# whenever it exits, so center survives crashes and API restarts.
while :; do
  cd /Users/Agent/Desktop/vcfiles/wogo
  ./bin/boss serve --dev >> /tmp/openboss.log 2>&1
  echo "[supervisor] center exited; restarting in 1s" >> /tmp/openboss.log
  sleep 1
done
