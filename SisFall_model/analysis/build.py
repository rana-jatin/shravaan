"""Assemble the report, and optionally emit isolated section previews for QA."""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))


def build():
    p = [open(os.path.join(HERE, "report_head.html"), encoding="utf-8").read(),
         open(os.path.join(HERE, "report_body.html"), encoding="utf-8").read(),
         "<script>\n" + open(os.path.join(HERE, "_data.js"), encoding="utf-8").read() + "\n</script>\n",
         "<script>\n" + open(os.path.join(HERE, "report_charts.js"), encoding="utf-8").read() + "\n</script>\n"]
    out = "".join(p)
    dst = os.path.join(HERE, "sisfall_report.html")
    open(dst, "w", encoding="utf-8").write(out)
    return out, dst


def preview(html, keep, theme, name):
    """Wrap for standalone viewing: add the doctype the Artifact host supplies,
    force a theme, and show only the named sections."""
    css = ("<style>section{display:none!important}" +
           "".join(f"#{k}{{display:block!important}}" for k in keep) +
           ".mast,.rail,footer,#stats,#stats+p{display:none!important}"
           ".wrap{grid-template-columns:minmax(0,1fr)!important}"
           "main{padding-top:16px}</style>")
    doc = (f'<!doctype html><html lang="en" data-theme="{theme}"><head><meta charset="utf-8">'
           f'<meta name="viewport" content="width=device-width,initial-scale=1">'
           f'{html}{css}</head><body></body></html>')
    # move everything that belongs in body out of head
    i = doc.index('<div class="wrap">')
    doc = doc[:i] + "</head><body>" + doc[i:].replace("</head><body></body>", "") + "</body></html>"
    path = os.path.join(HERE, f"_preview_{name}.html")
    open(path, "w", encoding="utf-8").write(doc)
    return path


if __name__ == "__main__":
    html, dst = build()
    print(dst, round(len(html.encode()) / 1024, 1), "KB")
    if "--preview" in sys.argv:
        for theme in ("light", "dark"):
            print(preview(html, ["sensors", "fingerprint"], theme, f"a_{theme}"))
            print(preview(html, ["leak"], theme, f"b_{theme}"))
            print(preview(html, ["classes"], theme, f"c_{theme}"))
            print(preview(html, ["benchmark"], theme, f"d_{theme}"))
