# PostgREST /rest/v1/rpc/<fn> utánzat a helyi Postgreshez (csak tesztekhez).
# Használat: python3 tests/mock_rpc.py <postgres socket könyvtár>
import json, subprocess, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
SOCK = sys.argv[1]
PORT = sys.argv[2] if len(sys.argv) > 2 else '54329'
SIG = {
  'app_gate_version': ['p_app'],
  'cm_info': ['p_password'], 'cm_list': ['p_password'],
  'cm_set_last_issued': ['p_password', ('p_last', 'int')],
  'cm_get': ['p_password', ('p_order_no', 'int')],
  'cm_create': ['p_password', ('p_data', 'jsonb')],
  'cm_update': ['p_password', ('p_order_no', 'int'), ('p_data', 'jsonb')],
  'cm_set_cancelled': ['p_password', ('p_order_no', 'int'), ('p_cancelled', 'boolean'), 'p_reason', 'p_user_name'],
  'cm_set_prices': ['p_password', ('p_items', 'jsonb')],
  'cm_partner_delete': ['p_password', 'p_name'],
}
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_OPTIONS(self):
        self.send_response(204); self.cors(); self.end_headers()
    def cors(self):
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Headers', '*')
    def do_POST(self):
        fn = self.path.rsplit('/', 1)[-1]
        body = self.rfile.read(int(self.headers.get('Content-Length') or 0)) or b'{}'
        if fn not in SIG:
            return self.reply(404, {'message': 'no such function'})
        parts = []
        for p in SIG[fn]:
            name, typ = (p, 'text') if isinstance(p, str) else p
            expr = f"(a->'{name}')" if typ == 'jsonb' else f"(a->>'{name}')::{typ}"
            parts.append(f"{name} => {expr}")
        sql = f"set role anon;\nselect public.{fn}({', '.join(parts)}) from (select :'args'::jsonb a) x;\n"
        r = subprocess.run(['psql', '-h', SOCK, '-p', PORT, '-U', 'postgres', '-qtA', '-v', 'ON_ERROR_STOP=1',
                            '-v', 'args=' + body.decode('utf8'), '-f', '-'], input=sql.encode(), capture_output=True)
        if r.returncode != 0:
            err = r.stderr.decode().strip().splitlines()
            msg = next((l.split('ERROR:', 1)[1].strip() for l in err if 'ERROR:' in l), 'error')
            return self.reply(400, {'message': msg, 'code': 'P0001'})
        out = r.stdout.decode().strip()
        self.send_response(200); self.cors()
        self.send_header('Content-Type', 'application/json'); self.end_headers()
        self.wfile.write((out if out else 'null').encode())
    def reply(self, code, obj):
        self.send_response(code); self.cors(); self.send_header('Content-Type', 'application/json'); self.end_headers()
        self.wfile.write(json.dumps(obj).encode())
ThreadingHTTPServer(('127.0.0.1', 8787), H).serve_forever()
