#!/usr/bin/env python3
"""Az eredeti Word-sablonból (sablon/cine001_megrendelo_eredeti.docx) tokenizált
sablont készít (public/assets/megrendelo-sablon.docx), amelyet a böngésző tölt ki.

A sárgával kiemelt helyőrzők a Wordben több „run”-ra vannak szétszabdalva, ezért
itt, egyszer, előre egyetlen runra cseréljük őket ({{TOKEN}} szöveggel), a sárga
kiemelést pedig eltávolítjuk. A böngészőnek így csak szöveget kell cserélnie.

Futtatás:  python3 tools/prepare_template.py
"""
import copy
import pathlib
import sys
import zipfile

from lxml import etree

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = ROOT / "sablon" / "cine001_megrendelo_eredeti.docx"
DST = ROOT / "public" / "assets" / "megrendelo-sablon.docx"

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
NS = {"w": W}


def q(tag):
    return "{%s}%s" % (W, tag)


def own_runs(p):
    """A bekezdés saját runjai (szövegdobozok belseje nélkül)."""
    return [r for r in p.findall("w:r", NS)]


def own_text(p):
    return "".join(t.text or "" for r in own_runs(p) for t in r.findall("w:t", NS))


def strip_highlight(el):
    for h in el.iter(q("highlight")):
        h.getparent().remove(h)


def replace_runs(p, keep_prefix_runs, token_text, bold=None):
    """A bekezdés runjait (az első keep_prefix_runs kivételével) egyetlen,
    token_text szövegű runra cseréli; a formázást az első cserélt runtól veszi."""
    runs = own_runs(p)
    targets = runs[keep_prefix_runs:]
    if not targets:
        raise SystemExit("Nincs cserélhető run: %r" % own_text(p))
    new_r = copy.deepcopy(targets[0])
    for child in list(new_r):
        if child.tag != q("rPr"):
            new_r.remove(child)
    rpr = new_r.find("w:rPr", NS)
    if rpr is not None:
        strip_highlight(rpr)
        if bold is False:
            for b in rpr.findall("w:b", NS):
                rpr.remove(b)
    t = etree.SubElement(new_r, q("t"))
    t.text = token_text
    t.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
    # régi runok és helyesírási jelölők törlése
    first_idx = list(p).index(targets[0])
    for r in targets:
        p.remove(r)
    for pe in p.findall("w:proofErr", NS):
        p.remove(pe)
    p.insert(first_idx, new_r)


# bekezdés szövege -> (megtartott runok száma, token)
TARGETS = {
    "Megrendelés azonosító: CINE001": (1, "{{ORDER_CODE}}"),
    "Onscreen/Autókihelyezés/Display/stb": (0, "{{SURFACE}}"),
    "Pl. ERSTE zsebpénz / ONE tavasz, stb": (0, "{{CAMPAIGN_NAME}}"),
    "Pl. Mindenhol, kivéve KIDS/csak 18-as": (0, "{{CAMPAIGN_SPEC}}"),
    "X mp": (0, "{{SPOT}}"),
    "eeee.hh.nn - eeee.hh.nn (X hét)": (0, "{{PERIOD}}"),
    "keretszerződés szerinti elszámolás": (0, "{{PRICE}}"),
    "Dátum:": (0, "Dátum: {{ORDER_DATE}}"),
}


def main():
    if not SRC.exists():
        sys.exit("Hiányzik az eredeti sablon: %s" % SRC)
    with zipfile.ZipFile(SRC) as zin:
        doc = etree.fromstring(zin.read("word/document.xml"))
        found = set()
        for p in doc.iter(q("p")):
            txt = own_text(p)
            if txt in TARGETS and txt not in found:
                keep, token = TARGETS[txt]
                replace_runs(p, keep, token)
                found.add(txt)
        missing = set(TARGETS) - found
        if missing:
            sys.exit("Nem található helyőrző a sablonban: %s" % sorted(missing))
        strip_highlight(doc)
        xml = etree.tostring(doc, xml_declaration=True, encoding="UTF-8", standalone=True)

        DST.parent.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(DST, "w", zipfile.ZIP_DEFLATED) as zout:
            for item in zin.infolist():
                data = xml if item.filename == "word/document.xml" else zin.read(item.filename)
                zout.writestr(item, data)
    print("Kész:", DST.relative_to(ROOT), "-", len(found), "helyőrző tokenizálva")


if __name__ == "__main__":
    main()
