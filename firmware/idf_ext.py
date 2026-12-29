"""Let idf.py -D supply the origin on each invocation, including cached builds."""

import os

import click

from sammy_origin import checked_origin


def supply_origin(ctx, args, tasks):
    # CMake -D values persist across builds. Also pass this invocation's explicit
    # value to Ninja so an incremental build cannot silently reuse a cached host.
    for entry in args.define_cache_entry:
        key, _, value = entry.partition("=")
        if key.split(":", 1)[0] == "SAMMY_APP_ORIGIN":
            try:
                origin = checked_origin(value)
            except ValueError as error:
                raise click.ClickException(str(error)) from None
            if os.environ.setdefault("SAMMY_APP_ORIGIN", origin) != origin:
                raise click.ClickException("Conflicting SAMMY_APP_ORIGIN values.")


def action_extensions(base_actions, project_dir):
    return {"global_action_callbacks": [supply_origin]}
