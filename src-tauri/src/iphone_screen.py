"""Notch: iPhone-Bildschirm mit Bedienung am PC (gestartet von iphone_screen.rs).

Startet die Web-Ansicht von pymobiledevice3 (`developer core-device display serve-web`, doronz88, GPL-3.0;
nicht Teil der Notch, der Nutzer installiert es selbst). Aenderungen:
- Beruehrungen gehen ueber den Indigo-HID-Dienst. Der Weg der Ansicht (universal HID, `send_touchscreen`) meldete
  auf iOS 27.2 „ok“, wirkte aber nicht; `hid tap`/`hid drag` (Indigo) wirkten.
- Ton auch unter Windows (AAC-ELD ueber FFmpeg statt AudioToolbox, siehe _FfmpegEld).
- Die Seite bekommt die Notch-Oberflaeche aus `iphone_screen_ui.html` daneben (nur das iPhone, Menue in Glas).

Aufruf: python -I iphone_screen.py [Optionen von serve-web], z. B. --udid <UDID> --http-port 53320
"""
import json
import sys
from pathlib import Path

from pymobiledevice3.remote.core_device import hid_service as hs
from pymobiledevice3.remote.core_device import screen_stream as ss


async def _touch(self, body: bytes):
    """POST /touch {type: contact|release|tap, x, y[, edge]}; x/y 0..65535 in der Ausrichtung des Panels (wie die Ansicht
    sie schickt). edge 1..4 (oben/links/unten/rechts) macht daraus eine Randgeste (Home, Kontrollzentrum ...): ohne die
    Kennung behandelt iOS auch einen Zug ab dem Rand als normales Ziehen in der App."""
    try:
        d = json.loads(body)
        op = str(d["type"])
        x = min(max(int(d["x"]) / 65535, 0.0), 1.0)
        y = min(max(int(d["y"]) / 65535, 0.0), 1.0)
        edge = int(d.get("edge", hs.DIGITIZER_EDGE_NONE))
        if not hs.DIGITIZER_EDGE_NONE <= edge <= hs.DIGITIZER_EDGE_RIGHT:
            raise ValueError("edge")
    except (KeyError, TypeError, ValueError) as e:
        return 400, f"invalid touch request: {e}".encode()
    await self._ensure_hid()
    ind = self._indigo
    if op == "contact":
        # erster Kontakt beginnt die Beruehrung, weitere bewegen den Finger
        kind = hs.DIGITIZER_EVENT_POSITION if getattr(self, "_notch_down", False) else hs.DIGITIZER_EVENT_START
        await ind.send_digitizer(x, y, kind, edge=edge)
        self._notch_down = True
    elif op == "release":
        await ind.send_digitizer(x, y, hs.DIGITIZER_EVENT_END, edge=edge)
        self._notch_down = False
    elif op == "tap":
        await ind.tap(x, y)
        self._notch_down = False
    else:
        return 400, f"unknown touch type {op!r}".encode()
    return 200, b"ok"


ss.ScreenStreamServer._handle_touch = _touch


class _FfmpegEld:
    """Ton ausserhalb von macOS: AAC-ELD mit FFmpeg (PyAV, kommt mit pymobiledevice3) statt AudioToolbox.

    Apples Kennung F8E64000 meldet 512 Samples je Paket, gesendet werden 480 (AudioToolbox wird darauf
    festgenagelt). FFmpeg braucht deshalb F8E65000 (frameLengthFlag=1) und Rate/Kanaele vorab, sonst verwirft
    es jedes Paket. Ausgabe wie das Original: s16le, 48 kHz, Stereo, 1920 Bytes je Paket.
    """

    ASC_480 = bytes([0xF8, 0xE6, 0x50, 0x00])

    def __init__(self, _cookie: bytes = b"") -> None:
        import av

        self._c = av.CodecContext.create("aac", "r")
        self._c.extradata = self.ASC_480
        self._c.sample_rate = 48000
        self._c.layout = "stereo"
        self._r = av.AudioResampler(format="s16", layout="stereo", rate=48000)

    def decode(self, au: bytes) -> bytes:
        import av

        out = bytearray()
        for frame in self._c.decode(av.Packet(au)):
            for pcm in self._r.resample(frame):
                out += bytes(pcm.planes[0])[: pcm.samples * 4]
        return bytes(out)


if sys.platform != "darwin":
    ss.AACELDDecoder = _FfmpegEld
    ss.ScreenStreamServer._missing_audio_deps = staticmethod(lambda: [])


def _notch_page(html: bytes, ui: str) -> bytes:
    """Notch-Oberflaeche (iphone_screen_ui.html: Stil | Menue | Skript) in die Ansicht setzen."""
    style, menu, script = ui.split("<!--split-->")
    page = html.decode("utf-8")
    tag = '<script src="/viewer.js"></script>'
    if tag not in page or "</head>" not in page:
        return html  # andere pymobiledevice3-Version: Originalansicht lassen
    page = page.replace("</head>", style + "</head>", 1)
    page = page.replace(tag, menu + tag + script, 1)
    return page.encode("utf-8")


_ui = Path(__file__).with_name("iphone_screen_ui.html")
if _ui.is_file():
    ss.VIEWER_HTML = _notch_page(ss.VIEWER_HTML, _ui.read_text(encoding="utf-8"))

if __name__ == "__main__":
    from pymobiledevice3.__main__ import main

    sys.argv = ["pymobiledevice3", "developer", "core-device", "display", "serve-web", *sys.argv[1:]]
    sys.exit(main())
