import argparse
import base64
import binascii
from contextlib import closing
from datetime import date
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import sqlite3
from urllib.parse import quote, urlsplit
from uuid import uuid4
import webbrowser
from zipfile import BadZipFile, ZipFile
import sys

VENDOR = Path(__file__).resolve().with_name("excel-runtime.zip")
if VENDOR.is_file():
    sys.path.insert(0, str(VENDOR))

from openpyxl import Workbook, load_workbook
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
from openpyxl.styles import Font, PatternFill
from openpyxl.utils.exceptions import InvalidFileException

ROOT = Path(__file__).resolve().parent
SCHEMA = json.loads((ROOT / 'schema.json').read_text(encoding='utf-8'))
MAX_FILE = 15 * 1024 * 1024
MAX_WORKBOOK = 8 * 1024 * 1024
EDIT_METADATA = '_DailyWork'
REPORT_SHEETS = {kind: spec['label'].replace('&', 'and') for kind, spec in SCHEMA['types'].items()}

DDL = """
CREATE TABLE IF NOT EXISTS records(
 id INTEGER PRIMARY KEY, kind TEXT NOT NULL, fields TEXT NOT NULL,
 parent INTEGER REFERENCES records(id), revision INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS logs(
 id INTEGER PRIMARY KEY, record INTEGER NOT NULL REFERENCES records(id),
 day TEXT NOT NULL, note TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS attachments(
 id INTEGER PRIMARY KEY, record INTEGER NOT NULL REFERENCES records(id),
 name TEXT NOT NULL, data BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS lookups(key TEXT PRIMARY KEY, choices TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS records_parent ON records(parent);
CREATE INDEX IF NOT EXISTS logs_record ON logs(record);
CREATE INDEX IF NOT EXISTS attachments_record ON attachments(record);
"""

def connect():
    db = sqlite3.connect(DATABASE, timeout=10)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA foreign_keys = ON')
    return db

def record(row):
    fields = dict.fromkeys(SCHEMA['types'][row['kind']]['fields'].split(), '')
    fields.update(json.loads(row['fields']))
    return {'id': row['id'], 'kind': row['kind'], 'parent': row['parent'],
            'revision': row['revision'], **fields}

def choices(db):
    return {row['key']: json.loads(row['choices']) for row in db.execute('SELECT * FROM lookups')}

def fetch(db, identifier):
    row = db.execute('SELECT * FROM records WHERE id=?', (identifier,)).fetchone()
    if row is None:
        raise LookupError('Record not found.')
    return record(row)

def board(db):
    return {'records': [record(row) for row in db.execute('SELECT * FROM records ORDER BY id')],
            'lookups': choices(db)}

def detail(db, identifier):
    entry = fetch(db, identifier)
    entry['logs'] = [dict(row) for row in db.execute('SELECT id, day, note FROM logs WHERE record=? ORDER BY id DESC', (identifier,))]
    entry['files'] = [dict(row) for row in db.execute('SELECT id, name, length(data) AS size FROM attachments WHERE record=? ORDER BY id', (identifier,))]
    entry['actions'] = [record(row) for row in db.execute('SELECT * FROM records WHERE parent=? ORDER BY id', (identifier,))]
    return entry

def save(db, body):
    identifier = body.get('id')
    prior = fetch(db, identifier) if identifier is not None else None
    kind = prior['kind'] if prior else body.get('kind')
    if kind not in SCHEMA['types']:
        raise ValueError('Unknown record type.')
    spec = SCHEMA['types'][kind]
    parent = prior['parent'] if prior else body.get('parent')
    if parent is not None and (kind != 'action' or 'actions' not in SCHEMA['types'][fetch(db, parent)['kind']]['features']):
        raise ValueError('Choose a valid parent record.')
    supplied = body['fields']
    fields = {key: supplied.get(key, '').strip() for key in spec['fields'].split()}
    if not fields['date']:
        raise ValueError('Date is required.')
    required = {'org':'company', 'leave':'name'}.get(kind, 'title')
    if not fields.get(required):
        raise ValueError(f"{SCHEMA['labels'][required]} is required.")
    for key in ('date','start','end'):
        if fields.get(key):
            fields[key] = date.fromisoformat(fields[key]).isoformat()
    if kind == 'leave' and fields['start'] and fields['end'] and fields['end'] < fields['start']:
        raise ValueError('End Date must be on or after Start Date.')
    if 'status' in spec['fields'].split() and not fields['status']:
        raise ValueError('Status is required.')
    for key, options in choices(db).items():
        value = fields.get(key)
        if value and value not in options and (prior is None or prior.get(key) != value):
            raise ValueError(f'Choose a valid {SCHEMA["labels"][key]}.')
    encoded = json.dumps(fields)
    if prior:
        if prior['revision'] != body.get('revision'):
            raise RuntimeError('This record was updated elsewhere. Reopen it and try again.')
        db.execute('UPDATE records SET fields=?, revision=revision+1 WHERE id=?', (encoded, identifier))
    else:
        highest = db.execute('SELECT COALESCE(MAX(id), 0) FROM records').fetchone()[0]
        identifier = max(highest, int(setting(db, 'deleted-id-floor') or 0)) + 1
        db.execute('INSERT INTO records(id,kind,fields,parent) VALUES (?,?,?,?)',
                   (identifier, kind, encoded, parent))
    logs = body.get('logs', [])
    if body.get('note', '').strip():
        logs = [*logs, {'note': body['note'], 'day': body.get('logDay') or date.today().isoformat()}]
    if logs and 'logs' not in spec['features']:
        raise ValueError('This record does not support logs.')
    for log in logs:
        note = log['note'].strip()
        if not note:
            raise ValueError('Log text is required.')
        day = date.fromisoformat(log['day']).isoformat()
        db.execute('INSERT INTO logs(record,day,note) VALUES (?,?,?)', (identifier, day, note))
    actions = body.get('actions', [])
    if actions and 'actions' not in spec['features']:
        raise ValueError('This record does not support linked actions.')
    for action in actions:
        save(db, {'kind': 'action', 'parent': identifier, 'fields': action})
    files = body.get('files', [])
    if files and 'files' not in spec['features']:
        raise ValueError('This record does not support attachments.')
    for f in files:
        name = f['name'].replace('\\','/').rsplit('/',1)[-1][:255]
        data = base64.b64decode(f['data'], validate=True)
        if not name or len(data) > MAX_FILE:
            raise ValueError('Each attachment needs a filename and must be 15 MB or smaller.')
        db.execute('INSERT INTO attachments(record,name,data) VALUES (?,?,?)', (identifier, name, data))
    return detail(db, identifier)

def delete_record(db, body):
    entry = fetch(db, body['id'])
    if entry['revision'] != body['revision']:
        raise RuntimeError('This record was updated elsewhere. Reopen it before deleting.')
    identifier = entry['id']
    highest = db.execute('SELECT MAX(id) FROM records').fetchone()[0]
    # An older Excel export must never refer to a replacement record with a reused ID.
    floor = max(highest, int(setting(db, 'deleted-id-floor') or 0))
    db.execute('INSERT OR REPLACE INTO settings VALUES (?,?)', ('deleted-id-floor', str(floor)))
    for table in ('logs', 'attachments'):
        db.execute(f'DELETE FROM {table} WHERE record IN (SELECT id FROM records WHERE id=? OR parent=?)',
                   (identifier, identifier))
    db.execute('DELETE FROM records WHERE parent=?', (identifier,))
    db.execute('DELETE FROM records WHERE id=?', (identifier,))
    return {'deleted': identifier}


def write_lookups(db, body):
    if set(body) != set(SCHEMA['lookups']):
        raise ValueError('All three lookup lists are required.')
    for key, values in body.items():
        if not isinstance(values,list):
            raise ValueError('Use one option per line.')
        options = list(dict.fromkeys(value.strip() for value in values if value.strip()))
        if not options or (key == 'status' and 'Open' not in options):
            raise ValueError('Each list needs an option. Keep Open as the new-record default.')
        db.execute('UPDATE lookups SET choices=? WHERE key=?', (json.dumps(options), key))
    return choices(db)

def worksheet(book, name, columns, rows):
    sheet = book.create_sheet(name[:31])
    sheet.append(columns)
    for values in rows:
        # Excel cannot represent certain ASCII control characters in cells.
        sheet.append([ILLEGAL_CHARACTERS_RE.sub('', value) if isinstance(value, str) else value
                      for value in values])
        for cell in sheet[sheet.max_row]:
            if isinstance(cell.value,str):
                cell.data_type = 's'
    sheet.freeze_panes = 'A2'
    sheet.auto_filter.ref = sheet.dimensions
    for cell in sheet[1]:
        cell.font = Font(bold=True, color='FFFFFF')
        cell.fill = PatternFill('solid', fgColor='702C40')
        sheet.column_dimensions[cell.column_letter].width = max(17,min(36,len(str(cell.value))+6))

def export_book(db, request):
    book = Workbook()
    book.remove(book.active)
    labels = SCHEMA['labels']
    editable = {}
    if request.get('all'):
        data = board(db)
        for kind,spec in SCHEMA['types'].items():
            keys = spec['fields'].split()
            name = REPORT_SHEETS[kind]
            editable[name] = kind
            write_record_sheet(book, name, keys, (r for r in data['records'] if r['kind'] == kind))
        worksheet(book,'Logs',['ID','Issue ID','Date','Log'],db.execute('SELECT id,record,day,note FROM logs'))
        worksheet(book,'Attachments',['ID','Record ID','Filename'],db.execute('SELECT id,record,name FROM attachments'))
        worksheet(book,'Lookups',['List','Option'],([labels[key],v] for key,values in data['lookups'].items() for v in values))
    else:
        index = request['report']
        if not isinstance(index,int) or not 0 <= index < len(SCHEMA['reports']):
            raise ValueError('Unknown report.')
        name,kind,open_only = SCHEMA['reports'][index]
        keys = SCHEMA['types'][kind]['fields'].split()
        rows = {r['id']:r for r in board(db)['records'] if r['kind']==kind and
                (not open_only or r['status'].lower() in {'open','working','parking'})}
        editable[name] = kind
        write_record_sheet(book, name, keys, (rows[i] for i in request['ids'] if i in rows))
    meta = book.create_sheet(EDIT_METADATA)
    meta.append(['DailyWork v2', setting(db, 'database-id')])
    for name, kind in editable.items():
        meta.append([name, kind])
    meta.sheet_state = 'veryHidden'
    target = io.BytesIO()
    book.save(target)
    return target.getvalue()

def setting(db, key):
    row = db.execute('SELECT value FROM settings WHERE key=?', (key,)).fetchone()
    return row['value'] if row else None


def write_record_sheet(book, name, keys, rows):
    worksheet(book, name, ['ID', 'Revision', 'Parent ID', *(SCHEMA['labels'][key] for key in keys)],
              ([r['id'], r['revision'], r['parent'], *(r.get(key, '') for key in keys)] for r in rows))


def cell_text(cell):
    if cell.data_type in {'f', 'e'}:
        raise ValueError('Replace formulas and Excel errors with values before uploading.')
    value = cell.value
    if isinstance(value, date):
        return value.isoformat()[:10]
    return '' if value is None else str(value).strip()


def optional_id(value):
    if value and (not value.isascii() or not value.isdecimal() or len(value) > 18 or int(value) < 1):
        raise ValueError('ID, Revision and Parent ID must be positive whole numbers.')
    return int(value) if value else None


def import_rows(db, book):
    if EDIT_METADATA not in book:
        raise ValueError('Start with an Excel file exported by this version of Daily Work Database.')
    meta = iter(book[EDIT_METADATA].values)
    if next(meta, ()) != ('DailyWork v2', setting(db, 'database-id')):
        raise ValueError('This workbook was exported from a different database.')
    permitted = {**{name: kind for name, kind, _ in SCHEMA['reports']},
                 **{name: kind for kind, name in REPORT_SHEETS.items()}}
    seen = set()
    added = updated = unchanged = 0
    for name, kind in meta:
        if permitted.get(name) != kind or kind not in SCHEMA['types'] or name not in book:
            raise ValueError('Restore the exported worksheet names before uploading.')
        sheet = book[name]
        keys = SCHEMA['types'][kind]['fields'].split()
        columns = ['ID','Revision','Parent ID',*(SCHEMA['labels'][key] for key in keys)]
        if sheet.max_row > 10001 or sheet.max_column != len(columns):
            raise ValueError(f'{name}: limit the sheet to 10,000 rows and keep the exported columns.')
        rows = sheet.iter_rows()
        if [cell.value for cell in next(rows, ())] != columns:
            raise ValueError(f'{name}: keep the original Excel column headings and order.')
        for line, cells in enumerate(rows, 2):
            if all(cell.value is None for cell in cells):
                continue
            try:
                identifier, revision, parent = (optional_id(cell_text(cell)) for cell in cells[:3])
                fields = {key: cell_text(cell) for key, cell in zip(keys, cells[3:])}
                if identifier is not None:
                    if identifier in seen:
                        raise ValueError('Duplicate record ID.')
                    seen.add(identifier)
                    prior = fetch(db, identifier)
                    if prior['kind'] != kind or prior['parent'] != parent:
                        raise ValueError('Keep existing record IDs and parent IDs unchanged.')
                    if all(prior.get(key, '') == value for key, value in fields.items()):
                        unchanged += 1
                        continue
                    if prior['revision'] != revision:
                        raise RuntimeError('This record changed after export. Export again and reapply your edits.')
                    updated += 1
                else:
                    if revision is not None:
                        raise ValueError('Leave both ID and Revision blank on a new row.')
                    if 'status' in keys:
                        fields['status'] = fields['status'] or 'Open'
                    added += 1
                save(db, {'id': identifier, 'revision': revision, 'parent': parent,
                          'kind': kind, 'fields': fields})
            except RuntimeError as error:
                raise RuntimeError(f'{name}, row {line}: {error}') from error
            except (LookupError, ValueError) as error:
                raise ValueError(f'{name}, row {line}: {error}') from error
    return {'added': added, 'updated': updated, 'unchanged': unchanged, 'alreadyImported': False}


def import_book(db, body):
    raw = base64.b64decode(body['data'], validate=True)
    if not raw or len(raw) > MAX_WORKBOOK:
        raise ValueError('Choose an Excel .xlsx file up to 8 MB.')
    try:
        with ZipFile(io.BytesIO(raw)) as archive:
            if sum(entry.file_size for entry in archive.infolist()) > 64 * 1024 * 1024:
                raise ValueError('The expanded workbook is too large.')
        book = load_workbook(io.BytesIO(raw), read_only=True, keep_links=False)
    except (BadZipFile, InvalidFileException, KeyError, OSError) as error:
        raise ValueError('Choose a valid Excel .xlsx workbook.') from error
    try:
        db.execute('BEGIN IMMEDIATE')
        fingerprint = 'workbook:' + sha256(raw).hexdigest()
        if setting(db, fingerprint):
            return {'added': 0, 'updated': 0, 'unchanged': 0, 'alreadyImported': True}
        result = import_rows(db, book)
        db.execute('INSERT INTO settings VALUES (?, ?)', (fingerprint, '1'))
        return result
    finally:
        book.close()


def initialize(no_seed=False):
    with closing(connect()) as db, db:
        db.executescript(DDL)
        db.execute('BEGIN IMMEDIATE')
        db.execute('INSERT OR IGNORE INTO settings VALUES (?, ?)', ('database-id', str(uuid4())))
        db.executemany('INSERT OR IGNORE INTO lookups VALUES (?,?)',
                       [(key, json.dumps(values)) for key, values in SCHEMA['lookups'].items()])
        seed_path = ROOT / 'initial-records.json'
        if not no_seed and seed_path.is_file() and not setting(db, 'initial-org-leave-20261204'):
            items = json.loads(seed_path.read_text(encoding='utf-8'))
            options = choices(db)['type2']
            required_options = {item['fields']['type2'] for item in items if item['kind'] == 'leave'}
            db.execute('UPDATE lookups SET choices=? WHERE key=?',
                       (json.dumps([*options, *sorted(required_options - set(options))]), 'type2'))
            candidates = board(db)['records']
            matched_ids = set()
            for item in items:
                matched = next((entry for entry in candidates if entry['kind'] == item['kind']
                                and entry['id'] not in matched_ids and
                                all(entry.get(key, '') == value for key, value in item['fields'].items())), None)
                if matched is None:
                    save(db, item)
                else:
                    matched_ids.add(matched['id'])
                    existing = {row['name'] for row in db.execute(
                        'SELECT name FROM attachments WHERE record=?', (matched['id'],))}
                    for attachment in item.get('files', []):
                        if attachment['name'] not in existing:
                            data = base64.b64decode(attachment['data'], validate=True)
                            db.execute('INSERT INTO attachments(record,name,data) VALUES (?,?,?)',
                                       (matched['id'], attachment['name'], data))
            db.execute('INSERT INTO settings VALUES (?, ?)', ('initial-org-leave-20261204', '1'))


class Handler(BaseHTTPRequestHandler):
    def send(self, data, content_type, status=200, filename=None):
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Cache-Control', 'no-store')
        if filename:
            self.send_header('Content-Disposition', "attachment; filename*=UTF-8''" + quote(filename))
        self.end_headers()
        self.wfile.write(data)

    def json(self, value, status=200):
        self.send(json.dumps(value).encode(), 'application/json', status)

    def handle_api(self, write=False):
        path = urlsplit(self.path).path
        try:
            with closing(connect()) as db, db:
                if write:
                    if self.headers.get_content_type() != 'application/json':
                        raise ValueError('Expected JSON.')
                    length = int(self.headers.get('Content-Length','0'))
                    if length <= 0:
                        raise ValueError('Expected a JSON request body.')
                    if length > 45 * 1024 * 1024:
                        raise ValueError('The total upload is too large. Save attachments in smaller batches.')
                    body = json.loads(self.rfile.read(length))
                    if not isinstance(body, dict):
                        raise ValueError('Expected a JSON object.')
                    if path == '/api/record':
                        db.execute('BEGIN IMMEDIATE')
                        result = save(db, body)
                    elif path == '/api/record/delete':
                        db.execute('BEGIN IMMEDIATE')
                        result = delete_record(db, body)
                    elif path == '/api/import':
                        result = import_book(db, body)
                    elif path == '/api/lookups':
                        result = write_lookups(db, body)
                    elif path == '/api/export':
                        content = export_book(db, body)
                        self.send(content, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename='Daily-Work.xlsx')
                        return
                    else:
                        raise LookupError('Page not found.')
                elif path == '/api/board':
                    result = board(db)
                elif path.startswith('/api/record/'):
                    result = detail(db, int(path.rsplit('/',1)[1]))
                elif path.startswith('/api/file/'):
                    row = db.execute('SELECT name,data FROM attachments WHERE id=?',(int(path.rsplit('/',1)[1]),)).fetchone()
                    if row is None:
                        raise LookupError('Attachment not found.')
                    self.send(row['data'], 'application/octet-stream', filename=row['name'])
                    return
                else:
                    raise LookupError('Page not found.')
            self.json(result)
        except (KeyError, IndexError):
            self.json({'error':'Missing or invalid request fields.'},400)
        except LookupError as error:
            self.json({'error':str(error)},404)
        except RuntimeError as error:
            self.json({'error':str(error)},409)
        except (ValueError, TypeError, AttributeError, binascii.Error) as error:
            self.json({'error':str(error)},400)

    def do_POST(self):
        self.handle_api(True)

    def do_GET(self):
        path = urlsplit(self.path).path
        assets = {
            '/': ('index.html', 'text/html; charset=utf-8'),
            '/app.js': ('app.js', 'text/javascript; charset=utf-8'),
            '/style.css': ('style.css', 'text/css; charset=utf-8'),
            '/schema.json': ('schema.json', 'application/json'),
        }
        if path in assets:
            name, content_type = assets[path]
            self.send((ROOT / name).read_bytes(), content_type)
        elif path == '/favicon.ico':
            self.send(b'', 'image/x-icon', 204)
        else:
            self.handle_api()

if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--strictPort', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=8000)
    parser.add_argument('--db', type=Path, default=ROOT / 'data' / 'daily-work.sqlite3')
    parser.add_argument('--open-browser', action='store_true')
    parser.add_argument('--no-seed', action='store_true', help='Start without the included work records.')
    args = parser.parse_args()
    DATABASE = args.db
    DATABASE.parent.mkdir(parents=True, exist_ok=True)
    initialize(args.no_seed)
    with ThreadingHTTPServer((args.host, args.port), Handler) as server:
        host = '127.0.0.1' if args.host == '0.0.0.0' else args.host
        url = f'http://{host}:{server.server_port}'
        print(f'Daily Work Database: {url}', flush=True)
        if args.host == '0.0.0.0':
            print('On your tablet or phone, use the Windows PC IPv4 address with port ' + str(server.server_port), flush=True)
        if args.open_browser:
            webbrowser.open(url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
