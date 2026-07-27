import sys
import json
from http.server import HTTPServer, BaseHTTPRequestHandler


class CaptureHandler(BaseHTTPRequestHandler):
    def do_ALL(self):
        content_length = int(self.headers.get('Content-Length', 0))
        body = self.rfile.read(content_length) if content_length else b''
        print(f"\n--- {self.command} {self.path} ---")
        print(f"Headers: {dict(self.headers)}")
        if body:
            try:
                print(f"Body: {json.loads(body)}")
            except Exception:
                print(f"Body: {body.decode('utf-8', errors='replace')}")
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'OK')

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_HEAD = do_OPTIONS = do_ALL


if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
    server = HTTPServer(('0.0.0.0', port), CaptureHandler)
    print(f"Listening on http://0.0.0.0:{port} ...")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down.")
        server.server_close()