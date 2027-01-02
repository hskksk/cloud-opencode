"""Check a saved production plan or remote state without printing any values."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
from urllib.parse import quote
import zipfile


PROD = Path(__file__).resolve().parent / "prod"
ENV_TYPE = "vercel_project_environment_variable"
SUPABASE_KEY_TYPES = {"supabase_apikey", "supabase_apikeys"}
PEPPER = f'{ENV_TYPE}.control_plane_secret["API_KEY_PEPPER_PREVIOUS"]'


class CheckError(Exception):
    pass


def secret_patterns():
    values = {
        os.environ.get(name, "")
        for name in (
            "TF_VAR_control_plane_database_password",
            "TF_VAR_supabase_access_token",
            "TF_VAR_supabase_database_password",
            "TF_TOKEN_app_terraform_io",
            "SUPABASE_ACCESS_TOKEN",
            "VERCEL_API_TOKEN",
        )
    }
    for app in ("control_plane", "console"):
        secrets = json.loads(os.environ.get(f"TF_VAR_{app}_secret_values", "{}"))
        values.update(secrets.values())
    values.update(json.loads(os.environ.get("TF_AUDIT_EXTRA_SECRETS", "[]")))
    patterns = set()
    for value in filter(None, values):
        patterns.update((value.encode(), quote(value, safe="").encode()))
        for ascii_only in (False, True):
            patterns.add(json.dumps(value, ensure_ascii=ascii_only)[1:-1].encode())
    if not patterns:
        raise CheckError("No known secrets were loaded for the scan.")
    return patterns


def scan(data, patterns):
    if any(pattern in data for pattern in patterns):
        raise CheckError("A known secret was found. Restrict access to the artifact and stop.")


def terraform_json(*args):
    env = {
        key: value for key, value in os.environ.items()
        if not key.startswith(("TF_LOG", "TF_CLI_ARGS"))
    }
    result = subprocess.run(
        ["terraform", f"-chdir={PROD}", *args],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if result.returncode:
        raise CheckError("Terraform could not read the plan or HCP Terraform state.")
    return result.stdout


def production_only(attributes, key):
    return (
        attributes.get("key") == key
        and attributes.get("target") == ["production"]
        and not attributes.get("git_branch")
        and not attributes.get("custom_environment_ids")
    )


def verify_plan(plan, allowed_creates, allow_pepper_removal):
    if plan.get("errored") or plan.get("complete") is False:
        raise CheckError("Terraform did not produce a complete plan.")
    changed = []
    env_ids = set()
    for resource in plan.get("resource_changes", []):
        if resource["type"] in SUPABASE_KEY_TYPES:
            raise CheckError("Read Supabase secret API keys through the ephemeral Management API request.")
        if resource["mode"] != "managed":
            continue
        if resource["type"] == "random_password":
            raise CheckError("Use an ephemeral random_password to generate signing keys.")
        address = resource["address"]
        change = resource["change"]
        actions = change["actions"]
        before, after = change.get("before"), change.get("after")
        is_env = resource["type"] == ENV_TYPE
        if actions == ["forget"]:
            retired_setting = (
                resource["name"] == "control_plane_deployment_config"
                and resource.get("index") in (
                    "SUPABASE_URL", "OPENCODE_DEFAULT_MODEL", "OPENCODE_ALLOWED_MODELS",
                    "SANDBOX_REGION", "GITHUB_ALLOWED_REPOSITORIES",
                )
            )
            if not is_env or (resource["name"] != "control_plane_config" and not retired_setting):
                raise CheckError(f"Unexpected removal from state for {address}.")
            changed.append(f"stop managing {resource.get('previous_address') or address}")
            continue

        if is_env:
            key = "SANDBOX_IMAGE" if address == f"{ENV_TYPE}.sandbox_image" else resource.get("index")
            for attributes in (before, after):
                if attributes is not None and not production_only(attributes, key):
                    raise CheckError(f"Check the key and Production-only scope of {address}.")
            if before and before.get("id"):
                identity = (before.get("project_id"), before["id"])
                if identity in env_ids:
                    raise CheckError("A Vercel environment variable ID is managed more than once.")
                env_ids.add(identity)
            if after and resource["name"].endswith("_secret") and any(
                after.get(field) is not None for field in ("value", "value_wo")
            ):
                raise CheckError(f"Use a write-only value at {address}.")

        if "delete" in actions and not (
            allow_pepper_removal and address == PEPPER and actions == ["delete"]
        ):
            raise CheckError(f"Deletion or replacement is blocked for {address}.")
        if "create" in actions and not (is_env and address in allowed_creates):
            raise CheckError(f"Unexpected creation of {address}. Check the import ID.")
        if previous_address := resource.get("previous_address"):
            changed.append(f"move {previous_address} to {address}")
        importing = change.get("importing") is not None
        if importing or actions != ["no-op"]:
            steps = ["import"] if importing else []
            steps.extend(action for action in actions if action != "no-op")
            action = ", ".join(steps)
            changed.append(f"{action} {address}")
    return changed


def verify_state(state):
    for resource in state["resources"]:
        kind = resource["type"]
        if kind in SUPABASE_KEY_TYPES:
            raise CheckError("A Supabase API key resource or data source was found. Check the state privately.")
        if kind == "random_password":
            raise CheckError("A managed random_password was found. Check the state privately.")
        if kind == ENV_TYPE and resource["name"].endswith("_secret"):
            fields = ("value", "value_wo")
        elif kind == "supabase_project":
            fields = ("database_password", "database_password_wo")
        elif kind == "supabase_settings":
            fields = ("auth", "database", "network", "pooler", "storage")
        else:
            continue
        for instance in resource["instances"]:
            if any(instance["attributes"].get(field) is not None for field in fields):
                raise CheckError(f"Unexpected stored attributes in {kind}. Check the state privately.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("plan", type=Path, nargs="?")
    parser.add_argument("--state", action="store_true", help="check the current remote state")
    parser.add_argument("--allow-create", action="append", default=[], metavar="ADDRESS")
    parser.add_argument("--allow-pepper-removal", action="store_true")
    args = parser.parse_args()
    if args.state == (args.plan is not None):
        parser.error("specify one saved plan or --state")

    try:
        patterns = secret_patterns()
        if args.state:
            data = terraform_json("state", "pull")
            scan(data, patterns)
            verify_state(json.loads(data))
            print("State check passed.")
        else:
            with zipfile.ZipFile(args.plan) as plan_file:
                for entry in plan_file.infolist():
                    scan(plan_file.read(entry), patterns)
            data = terraform_json("show", "-json", str(args.plan.resolve()))
            scan(data, patterns)
            changes = verify_plan(json.loads(data), args.allow_create, args.allow_pepper_removal)
            print("Plan check passed.")
            print("\n".join(changes) if changes else "No resource changes.")
    except CheckError as error:
        print(error, file=sys.stderr)
        return 1
    except (OSError, TypeError, KeyError, ValueError, AttributeError, zipfile.BadZipFile):
        # Parsing errors can contain fragments of the input.
        print("Unable to check Terraform artifacts or secret inputs.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
