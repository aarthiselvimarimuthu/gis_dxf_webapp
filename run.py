"""
Start the GIS to DXF web workspace.

    python run.py                 -> http://127.0.0.1:5000
    python run.py --host 0.0.0.0 --port 8080
"""

import argparse
import webbrowser
import threading

from webapp import create_app

app = create_app()


def main():
    parser = argparse.ArgumentParser(description="GIS to DXF Converter web workspace")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=5000)
    parser.add_argument("--debug", action="store_true")
    parser.add_argument("--no-browser", action="store_true", help="do not open a browser tab")
    args = parser.parse_args()

    url = f"http://{'127.0.0.1' if args.host in ('0.0.0.0', '::') else args.host}:{args.port}"
    print("=" * 60)
    print(" GIS TO DXF CONVERTER  -  web workspace")
    print(f" Open {url} in your browser   (Ctrl+C to stop)")
    print("=" * 60)

    if not args.no_browser and not args.debug:
        threading.Timer(1.2, lambda: webbrowser.open(url)).start()

    # threaded=True so the UI keeps polling while a conversion runs.
    app.run(host=args.host, port=args.port, debug=args.debug, threaded=True)


if __name__ == "__main__":
    main()
