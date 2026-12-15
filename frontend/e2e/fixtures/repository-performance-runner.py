#!/usr/bin/env python3
"""Deterministic staged runner for the isolated Playwright harness only."""
import json
import os
from pathlib import Path
import re
import sys
import time
from typing import Any

if sys.argv[1:] == ['--workflow-version']:
    print('spec-workflow-v1')
    sys.exit(0)

home = Path.home()
stage = os.environ['SPEC_BUILD_STAGE']
mode = os.environ['SPEC_TEST_REPOSITORY_MODE']
snapshot = Path(sys.argv[1]).read_text()
assert os.environ['SPEC_BUILD_RECURSIVE'] == '1'
instructions = Path(os.environ['SPEC_BUILD_INSTRUCTIONS_FILE']).read_text()
assert 'Retained cycle context:' in instructions
assert 'Prior-output review is required before planning:' not in instructions
Path(os.environ['SPEC_BUILD_SESSION_FILE']).write_text('ses_Fixture123\n')


def wait_for(marker):
    # Heighten observability for the browser without ending the work early.
    deadline = time.monotonic() + 40
    while not (home / marker).exists():
        if time.monotonic() >= deadline:
            sys.exit(f'Timed out waiting for fixture marker {marker}')
        time.sleep(0.03)


if snapshot.startswith('Server-generated batch-bound local commit only.'):
    assert 'run only its approved commit procedure and finish' in instructions
    print('Fixture committing the validated local patch', flush=True)
    wait_for('allow-commit')
    request = json.loads(snapshot.split('REQUEST_JSON\n')[1].split('\nHELPER_PYTHON')[0])
    helper = snapshot.split('HELPER_PYTHON\n```python\n')[1].rsplit('\n```', 1)[0]
    ns: dict[str, Any] = {'__name__': 'fixture_task'}
    exec(helper, ns)
    report = json.dumps(ns['commit'](Path.cwd(), request['plan']))
else:
    cycle = re.match(r'Recursive maintenance cycle (\d+)/10', snapshot)
    assert cycle is not None, 'Expected a recursive maintenance cycle snapshot'
    iteration = int(cycle[1])
    assert 'Reviewed GitHub repository: https://github.com/ai10xdev/spec\n' in snapshot
    assert 'There is no saved spec.' in snapshot
    with (home / 'launches').open('a') as launches:
        print(iteration, stage, file=launches)
    if mode == 'live':
        assert Path('README.md').is_file()
        before = 'read pinned README.md'
    else:
        before = Path('counter.txt').read_text().strip()
    print(f'Fixture cycle {iteration} {stage}: {before}', flush=True)
    if iteration == 1 and stage == 'builder':
        wait_for('allow-cycle-1')
    if stage == 'integrator':
        wait_for('allow-integrator')
    if mode == 'abort' and iteration == 3:
        print('[runner ses_Fixture123] "Builder outcome=aborted reportedTokens=663568 usage=unresolved error=Session rollover depth limit reached (2; token-budget)"')
        sys.exit(1)

    record = json.loads(snapshot.split('SPEC_RECURSIVE_REPORT_V1\n')[1].split('\n')[0])
    clean = mode == 'live' or (mode == 'passing' and iteration >= 3)
    record['complete'] = clean
    for coverage in record['coverage']:
        coverage.update(complete=clean, evidence=['Fixture observed committed repository content'])
    if mode == 'abort' and iteration == 1:
        record['coverage'][0]['complete'] = True
    if mode == 'stalled':
        for coverage in record['coverage']:
            coverage['evidence'] = [f'Fixture repeated the same observation in cycle {iteration}']
    if mode == 'review':
        record['hypotheses'] = [{'id': 'counter', 'severity': 'moderate', 'claim': 'Fixture finding requiring review',
                                 'disposition': 'open', 'evidence': ['Fixture observed counter 0']}]
    if stage == 'integrator':
        assert mode == 'passing' and iteration == 1 and before == '0'
        Path('counter.txt').write_text('1\n')
        Path('change-note.txt').write_text('Fixture verified the counter change.\n')
        record['files'] = ['counter.txt', 'change-note.txt']  # Deliberately not in Git's path order.
        record['hypotheses'] = [{'id': 'counter', 'severity': 'moderate', 'claim': 'Fixture counter',
                                 'disposition': 'resolved', 'evidence': ['Fixture validated 1']}]
    report = 'SPEC_RECURSIVE_REPORT_V1\n' + json.dumps(record) + '\nEND_SPEC_RECURSIVE_REPORT_V1'
    if stage == 'builder' and mode in ('passing', 'review') and iteration == 1:
        assert 'the retained Builder must leave the checkout unchanged' in instructions
        assessment = json.loads(instructions.split('SPEC_HANDOFF_ASSESSMENT_V1\n')[1].split('\n')[0])
        assessment.update(risk='low', scope=['Fixture counter'], acceptance=['Counter reads 1'],
                          checks_planned=['Read counter'], checks_observed=['Counter reads 0'],
                          side_effects=[], reversible=True, validation_available=True, human_review_required=mode == 'review')
        report += '\nSPEC_HANDOFF_ASSESSMENT_V1\n' + json.dumps(assessment) + '\nEND_SPEC_HANDOFF_ASSESSMENT_V1'

Path(os.environ['SPEC_BUILD_RESULT_FILE']).write_text(json.dumps({
    'version': 1, 'stage': stage, 'report': report,
}))
