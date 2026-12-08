# Feedback for dagster-community-components (open items against 0.10.212)

From moving Dagster Designer's writers off its own `dagster_designer_components` package. Checked against the
0.10.212 wheel. Items fixed in 0.10.209 through 0.10.212 are left out. Only what is still open is listed.

## 1. Credential fields: widget spellings

The `*_env_var` naming is consistent for env-based secrets, and the schema convention for marking them already
exists: `"ui:widget": "env_var"` (about 400 uses in 0.10.212), plus `"password"` (about 215) for literal secrets.
That covers what Designer needs. One loose end:

- `"secret"` is used in 6 places, next to `"password"` for the same purpose. Pick one spelling, or document that they are equivalent, so UIs only handle one.

(Designer's own form doesn't render `env_var` or `password` widgets yet. That is on our side, not the components'.)

## 2. Remaining field-name differences for the same concept

A form-to-component mapper still needs a small alias table for these. `key_pattern` / `file_pattern` / `blob_pattern`
are already aliased across the file and bucket monitors, which is the model to follow.

| Concept | Names in 0.10.212 |
|---|---|
| Asset list | `asset_keys` (`cron_schedule`, `asset_job`), `monitored_selection` (`asset_to_job_trigger_sensor`), `asset_key` (`freshness_check`) |
| Timezone | `execution_timezone` (`cron_schedule`) |
| Region | `region_name` (`s3_monitor`) |
| Timestamp / watermark column | `timestamp_column` (`freshness_check`), `watermark_column` (`sql_monitor`) |

Ask: accept `asset_selection`, `timezone`, `aws_region` and `timestamp_column` as aliases (`AliasChoices`) on the
components above.

## 3. `dagster-component` CLI and install flow

Not re-checked (the CLI is a separate package from the wheel inspected). Confirm whether these still happen:

- The stub `defs.yaml` from `add` contains a placeholder `asset_name: <component_id>`. For components where `asset_name` conflicts with another field (e.g. `data_contract`'s `target_asset_key`), a check-only instance fails validation. The stub should omit `asset_name` when the schema doesn't require it.
- Several `add` commands run in parallel against one project intermittently left the placeholder in place. Lock per project, or document that installs must run one at a time.

## 4. Minor

- `_CLASS_PATHS` in `__init__.py` is still a hand-maintained dict. Tools that go from a `type:` string to a component id parse it. A generated JSON index shipped in the package would be sturdier.
