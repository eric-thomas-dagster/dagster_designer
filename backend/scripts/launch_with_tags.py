"""`dg launch`, with two things it has no option for. The arguments are dg's own.

Tags on the run, from DESIGNER_RUN_TAGS as JSON. And dbt projects that stay put while the run is going: `dg` marks itself as development,
where every process that loads the project, and each step is one, deletes and re-makes Dagster's copy of every dbt project. Two that run at
the same time took it away from each other. The copy is made once, when this process loads the project.

Runs in the project's own Python. The processes a run starts for its steps load this file again, so it does nothing by itself.
"""


def main():
    import json
    import os
    import sys

    import dagster._cli.asset
    import dagster._cli.job
    from dagster_dg_cli.cli import main as dg

    tags = json.loads(os.environ.pop("DESIGNER_RUN_TAGS", "{}"))
    execute = dagster._cli.asset.execute_job

    def with_tags(*args, **kwargs):
        kwargs["tags"] = {**(kwargs.get("tags") or {}), **tags}
        os.environ.pop("DAGSTER_IS_DEV_CLI", None)  # the project is loaded by now
        return execute(*args, **kwargs)

    dagster._cli.asset.execute_job = dagster._cli.job.execute_job = with_tags  # for --assets and for --job
    sys.argv[0] = "dg"
    dg()


if __name__ == "__main__":
    main()
