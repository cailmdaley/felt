#!/usr/bin/env python3
"""Build a signed iOS Shortcut that dictates one turn to Shuttle.

The Shortcut runs Dictate Text, posts the words to the daemon's
`POST /api/v1/voice/dictate`, and shows the `summary` the daemon answers as a
notification: where the words went, or why they did not. Run it from the
Action Button, Back Tap, the lock screen or Siri; it needs no Safari page, so
leaving the app does not cut the microphone.

    scripts/dictate-shortcut.py --url https://<hub> [--name "Tell Shuttle"] [--out DIR]

`--url` is a daemon the phone reaches, such as a hub behind `tailscale serve`.
Signing uses macOS's `shortcuts sign --mode anyone`; elsewhere, or with
`--unsigned`, the unsigned plist is written instead, which iOS will not import.
"""

import argparse
import plistlib
import shutil
import subprocess
import sys
import uuid
from pathlib import Path

ATTACHMENT = "￼"


def output(name, action_uuid):
    return {"OutputName": name, "OutputUUID": action_uuid, "Type": "ActionOutput"}


def token(text, attachment=None):
    value = {"string": text}
    if attachment:
        value = {"string": ATTACHMENT, "attachmentsByRange": {"{0, 1}": attachment}}
    return {"Value": value, "WFSerializationType": "WFTextTokenString"}


def attachment(ref):
    return {"Value": ref, "WFSerializationType": "WFTextTokenAttachment"}


def action(identifier, **params):
    return {"WFWorkflowActionIdentifier": identifier, "WFWorkflowActionParameters": params}


def new_uuid():
    return str(uuid.uuid4()).upper()


def notification(title, body):
    return action(
        "is.workflow.actions.notification",
        UUID=new_uuid(),
        WFNotificationActionTitle=title,
        WFNotificationActionBody=token("", body),
        WFNotificationActionSound=False,
    )


def workflow(url):
    dictated, posted, summary, branch = (new_uuid() for _ in range(4))
    endpoint = url.rstrip("/") + "/api/v1/voice/dictate"

    actions = [
        action(
            "is.workflow.actions.dictatetext",
            UUID=dictated,
            WFDictateTextStopListening="After Pause",
        ),
        action(
            "is.workflow.actions.downloadurl",
            UUID=posted,
            WFURL=endpoint,
            WFHTTPMethod="POST",
            WFHTTPBodyType="JSON",
            WFJSONValues={
                "Value": {
                    "WFDictionaryFieldValueItems": [
                        {
                            "WFItemType": 0,
                            "WFKey": token("text"),
                            "WFValue": token("", output("Dictated Text", dictated)),
                        }
                    ]
                },
                "WFSerializationType": "WFDictionaryFieldValue",
            },
        ),
        action(
            "is.workflow.actions.getvalueforkey",
            UUID=summary,
            WFDictionaryKey="summary",
            WFGetDictionaryValueType="Value",
            WFInput=attachment(output("Contents of URL", posted)),
        ),
        # The daemon's summary; a hub that answers without one (booting,
        # refusing) shows its whole answer instead of an empty banner.
        action(
            "is.workflow.actions.conditional",
            GroupingIdentifier=branch,
            WFControlFlowMode=0,
            WFCondition=100,
            WFInput={"Type": "Variable", "Variable": attachment(output("Dictionary Value", summary))},
        ),
        notification("Shuttle", output("Dictionary Value", summary)),
        action("is.workflow.actions.conditional", GroupingIdentifier=branch, WFControlFlowMode=1),
        notification("Shuttle did not answer", output("Contents of URL", posted)),
        action(
            "is.workflow.actions.conditional",
            GroupingIdentifier=branch,
            WFControlFlowMode=2,
            UUID=new_uuid(),
        ),
    ]

    return {
        "WFWorkflowActions": actions,
        "WFWorkflowClientVersion": "2605.0.5",
        "WFWorkflowMinimumClientVersion": 900,
        "WFWorkflowMinimumClientVersionString": "900",
        "WFWorkflowHasOutputFallback": False,
        "WFWorkflowHasShortcutInputVariables": False,
        "WFWorkflowIcon": {"WFWorkflowIconStartColor": 3679049983, "WFWorkflowIconGlyphNumber": 59752},
        "WFWorkflowImportQuestions": [],
        "WFWorkflowInputContentItemClasses": [],
        "WFWorkflowOutputContentItemClasses": [],
        "WFWorkflowTypes": ["Watch"],
        "WFQuickActionSurfaces": [],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--url", required=True, help="daemon base URL the phone reaches")
    parser.add_argument("--name", default="Tell Shuttle", help="the Shortcut's name, and Siri's phrase")
    parser.add_argument("--out", default=".", help="directory to write <name>.shortcut into")
    parser.add_argument("--unsigned", action="store_true", help="write the plist without signing")
    args = parser.parse_args()
    if not args.url.startswith(("https://", "http://")):
        parser.error("--url needs its scheme, such as https://")

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    unsigned = out / f"{args.name}.unsigned.shortcut"
    signed = out / f"{args.name}.shortcut"
    unsigned.write_bytes(plistlib.dumps(workflow(args.url), fmt=plistlib.FMT_BINARY))

    if args.unsigned or not shutil.which("shortcuts"):
        print(unsigned)
        return 0 if args.unsigned else "shortcuts not found: signing needs macOS (or pass --unsigned)"

    subprocess.run(
        ["shortcuts", "sign", "--mode", "anyone", "--input", str(unsigned), "--output", str(signed)],
        check=True,
    )
    unsigned.unlink()
    print(signed)
    return 0


if __name__ == "__main__":
    sys.exit(main())
