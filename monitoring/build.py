"""Render Synthetic Platform API definitions and the issue-board workflow."""
import argparse
import json
import re
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
parser = argparse.ArgumentParser(description=__doc__)
sub = parser.add_subparsers(dest="command", required=True)
monitors = sub.add_parser("monitors")
monitors.add_argument("--origin", required=True)
monitors.add_argument("--location", required=True)
monitors.add_argument("--scenario", choices=["normal", "slow", "missing-reference"], default="normal")
monitors.add_argument("--bypass-csp", action="store_true", help="Permit the browser monitor to inject its agent on this lab origin")
monitors.add_argument("--disabled", action="store_true")
monitors.add_argument("--out", required=True, type=Path)
workflow = sub.add_parser("workflow")
workflow.add_argument("--webhook", required=True)
workflow.add_argument("--vault", required=True)
workflow.add_argument("--monitor", action="append", required=True)
workflow.add_argument("--out", required=True, type=Path)

def https_url(value, path):
    url = urlsplit(value)
    if (url.scheme != "https" or not url.hostname or url.username or url.password
            or url.query or url.fragment or url.path not in path):
        parser.error("Use a valid HTTPS URL")
    return value.rstrip("/")

def target(selector):
    return {"window": "ruxitWin[0]", "locators": [{"type": "CSS", "value": selector}]}

def click(name, selector):
    return {"name": name, "type": "CLICK", "button": "MOUSE_LEFT", "target": target(selector),
            "waitCondition": {"type": "PAGE_COMPLETE"}}

def threshold(kind, seconds, index=None, *, browser=True):
    return {"type": kind, "threshold": seconds,
            **({"samples": 3, "violatingSamples": 2, "dealertingSamples": 2} if browser else {}),
            **({"stepIndex": index} if index is not None else {})}

def build_monitors(args):
    origin = https_url(args.origin, ("", "/"))
    if not re.fullmatch(r"SYNTHETIC_LOCATION-[A-Fa-f0-9]{16}", args.location):
        parser.error("Use a platform SYNTHETIC_LOCATION identifier")
    base = {
        "enabled": not args.disabled,
        "locations": [args.location],
        "frequencyMin": 5,
        "outageHandling": {"globalOutages": True, "localOutages": False,
                           "globalConsecutiveOutageCountThreshold": 1, "retryOnError": False},
        "primaryGrailTags": [{"key": "lab", "value": "train-booking-synthetic"}],
    }
    browser_steps = [
        {"type": "NAVIGATE", "name": "Open booking", "url": f"{origin}/?scenario={args.scenario}",
         "waitCondition": {"type": "PAGE_COMPLETE"}},
        click("Find trains", "#find-trains"),
        click("Hold seat", "#hold-CS101"),
        {**click("Confirm booking and validate reference", "#confirm-booking"), "validationRules": [{
            "type": "CONTENT_MATCH", "matchingPattern": "CR-[A-F0-9]{8}",
            "regex": True, "failIfFound": False,
        }]},
        click("Release reservation", "#release-booking"),
    ]
    browser = {
        **base, "type": "BROWSER", "name": "Train Booking Lab - Browser transaction",
        "externalId": "train-booking-lab-browser", "configuration": {
            "device": {"name": "Desktop", "width": 1280, "height": 800, "scaleFactor": 1},
            "bypassCSP": args.bypass_csp,
        },
        "steps": browser_steps,
        "performanceThresholds": {"enabled": True, "thresholds": [
            threshold("STEP", 2.0, 2), threshold("MONITOR", 5.0)
        ]},
    }
    def step(name, path, status, method="GET", pre=None, post=None):
        return {
            "name": name, "url": origin + path, "methodType": method, "requestTimeout": 10,
            "constraints": [{"type": "HTTP_STATUSES", "properties": {"operator": "=", "value": str(status)}}],
            **({"preScript": pre, "requestBody": "{}",
                "configuration": {"headers": [{"name": "Content-Type", "value": "application/json"}]}} if pre else {}),
            **({"postScript": post} if post else {}),
        }
    js = lambda name: (HERE / name).read_text(encoding="utf-8")
    http = {
        **base, "type": "HTTP", "name": "Train Booking Lab - HTTP transaction",
        "externalId": "train-booking-lab-http",
        "outageHandling": {key: value for key, value in base["outageHandling"].items() if key != "retryOnError"},
        "steps": [
            step("Find trains", "/api/trains", 200, post=js("find-train.js")),
            step("Hold seat", "/api/holds", 201, "POST",
                 js("build-hold.js").replace("__SCENARIO__", json.dumps(args.scenario)), js("read-hold.js")),
            step("Confirm booking", "/api/confirm", 200, "POST", js("use-hold.js"), js("confirm-booking.js")),
            step("Release reservation", "/api/release", 200, "POST", js("use-hold.js"), js("check-release.js")),
        ],
        "performanceThresholds": {"enabled": True, "thresholds": [
            threshold("STEP", 1.5, 1, browser=False), threshold("MONITOR", 6.0, browser=False)
        ]},
    }
    args.out.mkdir(parents=True, exist_ok=True)
    for name, value in [("browser", browser), ("http", http)]:
        (args.out / (name + ".json")).write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")

def build_workflow(args):
    endpoint = https_url(args.webhook, ("/webhooks/dynatrace",))
    if not re.fullmatch(r"CREDENTIAL_VAULT_ENTRY-[A-Za-z0-9]+", args.vault):
        parser.error("Expected a platform Credential Vault entry ID")
    if any(not re.fullmatch(r"(BROWSER_MONITOR|HTTP_MONITOR|SYNTHETIC_TEST|HTTP_CHECK)-[A-Fa-f0-9]{16}", m) for m in args.monitor):
        parser.error("Expected browser and HTTP monitor entity IDs")
    # Match both classic and Smartscape identifiers for the same two monitors.
    aliases = list(args.monitor)
    for monitor in args.monitor:
        if monitor.startswith("BROWSER_MONITOR-"):
            aliases.append(monitor.replace("BROWSER_MONITOR-", "SYNTHETIC_TEST-", 1))
        if monitor.startswith("HTTP_MONITOR-"):
            aliases.append(monitor.replace("HTTP_MONITOR-", "HTTP_CHECK-", 1))
    ids = ", ".join(map(json.dumps, aliases))
    match = (f'matchesValue(affected_entity_ids, {{ {ids} }})'
             f' OR matchesValue(dt.synthetic.monitor.smartscape.id, {{ {ids} }})'
             ' OR matchesValue(event.name, "*Train Booking Lab - *")'
             ' OR matchesValue(primary_tags.lab, "train-booking-synthetic")')
    script = (HERE / "deliver.mjs").read_text(encoding="utf-8")
    script = script.replace("__ENDPOINT__", json.dumps(endpoint)).replace("__VAULT__", json.dumps(args.vault))
    document = {
        "title": "Train Booking Synthetic to Issue Board", "description": "Send train lab Synthetic problems to the existing issue board.",
        "isPrivate": True, "schemaVersion": 3,
        "tasks": {"deliver_issue": {
            "name": "deliver_issue", "action": "dynatrace.automations:run-javascript",
            "input": {"script": script}, "position": {"x": 0, "y": 1}, "predecessors": [],
        }},
        "trigger": {"eventTrigger": {"isActive": True, "triggerConfiguration": {
            "type": "davis-problem", "value": {
                "triggerOn": "open", "onProblemClose": False,
                "customFilter": "(" + match + ")",
                "categories": {key: key in ["availability", "error", "slowdown", "custom"] for key in
                               ["monitoringUnavailable", "availability", "error", "slowdown", "resource", "custom", "info"]},
            },
        }}},
    }
    args.out.write_text(json.dumps(document, indent=2) + "\n", encoding="utf-8")

args = parser.parse_args()
if args.command == "monitors":
    build_monitors(args)
else:
    build_workflow(args)
