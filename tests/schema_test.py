"""Tests of ci/schema.py's checks of AWP's message formats: a list entry has a
fixed size or a length, an embedded structure has a length, only the fields
of RUNS_TO_END run to the end of a message, the protocol document's variable
fields have a length of their own, and a released format only gains fields at
the end with a higher revision. Checks too that airfrog-ext-api leaves out a
value with rust = false, and that ci/release-firmware.py writes the released
formats, with its manifest and signing replaced.

Usage: python3 tests/schema_test.py
"""
import contextlib
import copy
import importlib.util
import io
import json
import os
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, 'ci'))
import schema  # noqa: E402

failures = 0
s = schema.load()


def check(ok, what):
    global failures
    if not ok:
        failures += 1
    print('%s %s' % ('ok  ' if ok else 'FAIL', what))


def changed(change):
    """The schema after change(data)."""
    data = copy.deepcopy(s.data)
    change(data)
    return schema.Schema(data)


def error(change):
    """The message the schema fails with after change(data), or None."""
    try:
        changed(change)
    except schema.SchemaError as e:
        return str(e)
    return None


def add_field(layout, field, at=None):
    def change(data):
        fields = data['layouts'][layout]['fields']
        fields.insert(len(fields) if at is None else at, field)
    return change


def set_entry(layout, name, entry):
    def change(data):
        next(f for f in data['layouts'][layout]['fields'] if f.get('name') == name)['entry'] = entry
    return change


for entry in ('rest', 'bytes', 'padded'):
    got = error(set_entry('BOARDS', 'entries', entry))
    check(got == "BOARDS.entries's entries have neither a fixed size nor a length",
          'a list of %s entries fails (%s)' % (entry, got))

got = error(add_field('BOARD_ENTRY', {'name': 'extra', 'type': 'rest'}))
check(got == "BOARD_ENTRY.extra runs to the end of the message and isn't in RUNS_TO_END",
      'a field that runs to the end and isn\'t in RUNS_TO_END fails (%s)' % got)


def ext_api(**flags):
    """airfrog-ext-api's module with a close code NEW that has flags."""
    def change(data):
        data['enums']['close']['values']['NEW'] = {'value': 4999, **flags}
    return schema.ext_api_module(changed(change))


module = ext_api(rust=False)
check('NEW: Self = Self(4999)' in ext_api() and 'NEW' not in module and '4999' not in module,
      'a value with rust = false is left out of airfrog-ext-api')


def document(layout, sizes=None):
    """The document's text for layout's table alone, with sizes' Size of each
    field it names."""
    table = '| Offset | Size | Field | Description |\n|---|---|---|---|\n'
    rows = [schema.spec_field(s, f) for f in layout.fields]
    rows = ''.join('| %s | %s | %s | |\n' % (offset, (sizes or {}).get(name, size), name)
                   for offset, size, name in rows)
    return '%s\n\n%s%s%s\n' % (layout.doc, (table + '\n') * (layout.doc_table - 1), table, rows)


def spec_problems(text, directory):
    path = os.path.join(directory, 'websocket-protocol.md')
    with open(path, 'w') as f:
        f.write(text)
    return schema.check_spec(s, path)


with tempfile.TemporaryDirectory() as directory:
    # A document with one table differs from the schema in every other one, so
    # these look for the one problem.
    entry = s.layouts['EXTENSION_ENTRY']
    problem = '%s: header is an embedded structure without a length' % entry.doc
    check(problem not in spec_problems(document(entry), directory),
          'an embedded structure with a length passes')
    check(problem in spec_problems(document(entry, {'header': '30'}), directory),
          'an embedded structure of a set size in the document fails')

    command = s.layouts['AIRFROG_CMD']
    problem = '%s: fields is variable without a length of its own' % command.doc
    check(problem not in spec_problems(document(command), directory), 'a field with Size rest passes')
    check(problem in spec_problems(document(command, {'fields': 'variable'}), directory),
          'Size variable for a field that runs to the end fails')
    text = '### Other\n\n| Size | Field |\n|---|---|\n| variable | things |\n'
    check('### Other: things is variable without a length of its own' in spec_problems(text, directory),
          'Size variable in a table of no layout fails')

    released = os.path.join(directory, 'awp-released.json')
    check(schema.check_released(s, released) == [], 'without released formats nothing fails')
    schema.write_released(s, released)
    check(schema.check_released(s, released) == [], 'the schema passes against its own formats')

    def problems(*changes):
        def change(data):
            for c in changes:
                c(data)
        return schema.check_released(changed(change), released)

    def next_revision(data):
        data['constants']['REVISION']['value'] += 1

    def field(layout, was, **values):
        def change(data):
            next(f for f in data['layouts'][layout]['fields'] if f.get('name') == was).update(values)
        return change

    def remove_field(layout):
        return lambda data: data['layouts'][layout]['fields'].pop()

    new = {'name': 'extra', 'type': 'u16'}
    check(problems(add_field('BOARD_ENTRY', new), next_revision) == [],
          'a new field at the end with a higher revision passes')
    got = problems(add_field('BOARD_ENTRY', new))
    check(got == ['layout BOARD_ENTRY has new fields without a higher REVISION'],
          'a new field without a higher revision fails (%s)' % got)
    for what, change in (('a new field before the end', add_field('BOARD_ENTRY', new, at=1)),
                         ("a field's type", field('BOARD_ENTRY', 'board', type='u16')),
                         ("a field's name", field('BOARD_ENTRY', 'board', name='id')),
                         ('a field removed', remove_field('BOARD_ENTRY'))):
        got = problems(change, next_revision)
        check(got == ['layout BOARD_ENTRY has a released field changed'], '%s fails (%s)' % (what, got))
    got = problems(lambda data: data['layouts'].pop('WIFI_SCAN'), next_revision)
    check(got == ["layout WIFI_SCAN was released and isn't in the schema"], 'a layout removed fails (%s)' % got)
    for layout in ('SERVICE_ENTRY', 'PIN_MAP_ENTRY', 'RGB_COLOUR'):
        got = problems(add_field(layout, new), next_revision)
        check(got == ["layout %s was released as a fixed-size entry, which can't change" % layout],
              'a new field in %s fails (%s)' % (layout, got))
    got = problems(add_field('OTA_WRITE', new), next_revision)
    check(got == ["layout OTA_WRITE runs to the end of the message, so it can't gain fields"],
          'a new field after one that runs to the end fails (%s)' % got)

    def number(table, name):
        def change(data):
            table(data)[name]['value'] += 0x40
        return change

    for what, name, table in (('message type', 'CLAIM', lambda d: d['enums']['type']['values']),
                              ('command', 'GET_BOARDS', lambda d: d['enums']['command']['values']),
                              ('error code', 'BUSY', lambda d: d['enums']['error']['values']),
                              ('close code', 'LOGIN_FAILED', lambda d: d['enums']['close']['values']),
                              ('wasm_state', 'RUNNING', lambda d: d['enums']['wasm_state']['values']),
                              ('service', 'RESET', lambda d: d['services'])):
        got = problems(number(table, name), next_revision)
        check(len(got) == 1 and got[0].startswith('%s %s was released as ' % (what, name)),
              "%s: a changed number fails (%s)" % (what, got))

    def command(data):
        data['enums']['command']['values']['NEW'] = {'value': 0x7F}

    got = problems(command)
    check(got == ['command NEW is new without a higher REVISION'], 'a new command without a higher revision fails (%s)' % got)
    check(problems(command, next_revision) == [], 'a new command with a higher revision passes')

    def operation(data):
        data['services']['RESET']['operations']['RESET_PINS'] += 0x40

    got = problems(operation, next_revision)
    check(got == ['operation RESET_RESET_PINS was released as 3 and is 67'],
          "an operation's number changed fails (%s)" % got)

    # Both checks of the generated files read the released formats.
    with open(released) as f:
        formats = json.load(f)
    formats['enums']['command']['GET_BOARDS'] += 1
    with open(released, 'w') as f:
        json.dump(formats, f)
    saved, schema.RELEASED = schema.RELEASED, released
    with contextlib.redirect_stderr(io.StringIO()) as err:
        status = schema.main(['check', 'site'])
    schema.RELEASED = saved
    check(status == 1 and 'awp-released.json: command GET_BOARDS was released as' in err.getvalue(),
          'check site fails against other released formats (%s)' % err.getvalue().strip())

    # ci/release-firmware.py, without a manifest or a signing server.
    spec = importlib.util.spec_from_file_location('release_firmware',
                                                  os.path.join(ROOT, 'ci', 'release-firmware.py'))
    script = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(script)
    written = []
    script.airfrog_release = lambda *args: {'version': '0.2.0'}
    script.load_manifest = lambda images, kind: {'type': kind, 'firmware': {}}
    script.write_manifest = lambda *args: written.append(args) or b'\0'
    script.RELEASED_FORMATS = released

    def release():
        argv, sys.argv = sys.argv, ['release-firmware.py', '--images', directory, '--signer', 'none',
                                    '--firmware', 'airfrog-mini', '--version', '0.2.0']
        try:
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                script.main()
        except SystemExit as e:
            return str(e.code)
        finally:
            sys.argv = argv
        return None

    got = release()
    check(got is not None and 'GET_BOARDS' in got and not written,
          'a release fails before signing when the schema differs from the released formats (%s)' % got)
    os.remove(released)
    got = release()
    check(got is None and len(written) == 1 and os.path.exists(released)
          and schema.check_released(s, released) == [], 'a release writes the released formats (%s)' % got)

sys.exit(1 if failures else 0)
