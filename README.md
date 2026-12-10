# Train Booking Synthetic Lab

A fictional rail reservation app for scripted browser monitors, scripted HTTP transactions, and latency thresholds. Synthetic problems from the lab reach the existing Issue Tracking board through a Dynatrace workflow.

See [the setup reference](SETUP.html) for a step-by-step list of files, commands, and verification.

## Run locally

Run `npm test` with Node.js 18 or newer. Run `npm start` and open http://127.0.0.1:3000 for the booking app.

## Deploy

On an Ubuntu VM with Docker/Compose, Python 3, jq, curl, and authenticated dtctl:

    export TRAIN_ORIGIN=https://YOUR-TRAIN-HOST
    export SYNTHETIC_LOCATION_ID=SYNTHETIC_LOCATION-YOUR_LOCATION_ID
    export DTCTL_CONTEXT=YOUR_WRITE_CONTEXT
    export ISSUE_BOARD_ENV=/path/to/issue-tracking/.env
    RUN_SMOKE=1 EXECUTE_MONITORS=1 bash setup.sh

Point DNS at the VM first. The default uses a dedicated Caddy instance on ports 80 and 443. With a shared reverse proxy, set PROXY_NETWORK and route the origin to train-booking-app:3000 on that network. The setup uses the existing issue board; it does not deploy another one. Set APP_ONLY=1 to run just the application deployment and HTTPS check.

## Run the experiments

- **Normal** is the default. Confirm both monitors complete and release their test reservations.
- **Slow seat hold** uses TRAIN_SCENARIO=slow when rerunning setup. The hold takes about 3.2 seconds; compare the step and overall durations. Browser thresholds are 2 seconds for the hold and 5 seconds overall. HTTP thresholds are 1.5 seconds for the hold and 6 seconds overall. Browser thresholds use two violating samples in a three-run window. HTTP thresholds use the tenant defaults (three of five runs).
- **Missing booking reference** uses TRAIN_SCENARIO=missing-reference. The confirmation still returns HTTP 200. The scripted checks fail because the reference is missing. A failed run's unreleased hold expires after five minutes.
- Restore TRAIN_SCENARIO=normal to observe recovery. Set MONITORS_DISABLED=1 on rerun to disable scheduled executions after the lab. The setup uses a five-minute cadence in one location. EXECUTE_MONITORS=1 also requests a single immediate execution of each monitor.

Use the Synthetic Platform API with an account allowed to read locations and read/write monitors. On-demand runs also need synthetic:monitors:execute. Provisioning the workflow requires workflow read/write, and the optional manual smoke test requires workflow execution permission. The workflow actor needs event read, JavaScript execution, and Vault access.

[Dynatrace Synthetic Platform API](https://docs.dynatrace.com/latest/reference/platform-synthetic-v1)

## Verify in Grail and on the shared board

    dtctl query "$(cat monitoring/executions.dql)"
    dtctl query "$(cat monitoring/problems.dql)"
    dtctl get workflow-executions --workflow YOUR_WORKFLOW_ID
    curl -fsS https://YOUR-BOARD/api/issues | jq '.issues[] | select(.service=="Train Booking")'

Look for a successful native browser and HTTP execution before switching scenarios.
For a missing-reference run, compare the confirmation's HTTP 200 with the
validation failure. For a slow run, compare the hold step with the other steps
and check the configured threshold window. Match the actual Davis problem ID
to the board's external ID and an Event-triggered workflow execution.
