#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Guards the VM's custom data (the cloud-init text) against changes by accident.

Azure cannot change custom data on a single VM that already exists ("For
single VMs, you can't update custom data in the VM model"), so redeploying
the template over a running install fails if the rendered cloud-init text
differs from what was deployed. This renders the text the way main.bicep
does, with the default parameters, and compares its hash with the one
recorded in infra/azure/customdata.default.sha256.

  python3 infra/azure/scripts/customdata_guard.py           check
  python3 infra/azure/scripts/customdata_guard.py --update  record the new hash

Run --update only when you mean to change what a new VM boots with, and say
in the change that installs deployed earlier cannot take the new custom
data (they need a rebuilt VM, or the file copied over by hand).

Known, low priority: gg-seed-keyvault.sh (part of the custom data) builds each
request with `jq -n --arg v "$value"`, which puts a secret's value on jq's
command line, readable in the process list for a moment. It is run once by an
administrator on the VM, so only a process on the VM itself could see it. It
gets fixed the next time the custom data has to change anyway (printf the
value into `jq -Rs`, as gg-vault-update.sh does).
"""
import base64, hashlib, pathlib, re, sys

AZ = pathlib.Path(__file__).resolve().parent.parent
RECORD = AZ / "customdata.default.sha256"
# Values main.bicep computes from parameters, here for the defaults.
DEFAULTS = {
    "__KEY_VAULT_NAME__": "KEYVAULT",
    "__DATA_DISK_DEVICE__": "/dev/disk/azure/scsi1/lun0",  # diskControllerType SCSI
}


def render() -> str:
    bicep = (AZ / "main.bicep").read_text()
    files = dict(re.findall(r"^var (\w+) = loadFileAsBase64\('([^']+)'\)", bicep, re.M))
    tokens = {t: v.strip() for t, v in re.findall(r"\{ token: '(__\w+__)', value: (.*?) \}\s*$", bicep, re.M)}
    text = (AZ / "cloud-init.yaml").read_text()
    for token, var in tokens.items():
        if var in files:
            value = base64.b64encode((AZ / files[var]).read_bytes()).decode()
        elif token in DEFAULTS:
            value = DEFAULTS[token]
        else:
            continue
        text = text.replace(token, value)
    left = sorted(t for t in tokens if t in text)
    if left:
        sys.exit(f"customdata_guard: tokens with no value in this script: {left}. "
                 "Add them to DEFAULTS (with their default) or to main.bicep's token list.")
    return text


def main() -> int:
    digest = hashlib.sha256(render().encode()).hexdigest()
    if "--update" in sys.argv:
        RECORD.write_text(digest + "\n")
        print("recorded", digest)
        return 0
    want = RECORD.read_text().strip() if RECORD.exists() else ""
    if digest != want:
        print("customdata_guard: the default custom data changed.\n"
              f"  recorded {want or '(none)'}\n  now      {digest}\n"
              "A VM that already exists cannot take new custom data, so redeploying the\n"
              "template over it would fail. If this change is on purpose, run\n"
              "  python3 infra/azure/scripts/customdata_guard.py --update\n"
              "and say in the change that existing installs need a rebuilt VM.", file=sys.stderr)
        return 1
    print("customdata_guard: default custom data unchanged")
    return 0


sys.exit(main())
