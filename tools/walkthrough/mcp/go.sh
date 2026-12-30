cd "$(dirname "$0")"
T=$(for t in list_projects get_project find_components get_component add_steps update_step remove_step check_project try_agent read_guide find_examples get_example preview_data list_connections list_schedules check_job; do printf 'mcp__dagster-designer__%s,' $t; done)
claude -p "$(cat prompt.txt)" --tools "" --mcp-config mcp.json --strict-mcp-config --setting-sources "" --disallowedTools mcp__dagster-designer__look_up_values,mcp__dagster-designer__run_project --allowedTools "${T%,}" --output-format stream-json --verbose --no-session-persistence < /dev/null | python3 -u -c "
import sys,time
s=time.time()
for l in sys.stdin: print(round(time.time()-s,1), l, end='', flush=True)" > session.txt 2> session.err
echo done >> session.err
