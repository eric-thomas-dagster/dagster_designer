"""`dg launch`, with tags on the run: it has no option for them. They come in DESIGNER_RUN_TAGS as JSON; the arguments are dg's own.

Runs in the project's own Python. The processes a run starts for its steps load this file again, so it does nothing by itself.
"""


def main():
    import json
    import os
    import sys

    import dagster._cli.asset as launching
    from dagster_dg_cli.cli import main as dg

    tags = json.loads(os.environ.pop("DESIGNER_RUN_TAGS"))
    execute = launching.execute_job

    def with_tags(*args, **kwargs):
        kwargs["tags"] = {**(kwargs.get("tags") or {}), **tags}
        return execute(*args, **kwargs)

    launching.execute_job = with_tags
    sys.argv[0] = "dg"
    dg()


if __name__ == "__main__":
    main()
